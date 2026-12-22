import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { isAuthenticated } from '@/app/lib/auth';
import { saveFile, getPublicUrl } from '@/app/lib/storage';
import { query } from '@/app/lib/db';
import { isValidWeekKey, detectWeekFromMenu } from '@/app/lib/week';
import type { WeeklyMenu } from '@/app/types';

function createAltText(fullText: string): string {
  if (fullText.length <= 150) return fullText;
  const truncated = fullText.slice(0, 150);
  const lastSpace = truncated.lastIndexOf(' ');
  return lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated;
}

function menuToText(menu: WeeklyMenu): string {
  return menu.days
    .map((day) => {
      const meals = day.meals.map((m) => `${m.name} ${m.price} Kč`).join(', ');
      return `${day.day} ${day.date}: ${meals}`;
    })
    .join('. ');
}

interface ExtractResult {
  menu: WeeklyMenu | null;
  // Srozumitelný popis pro admina, proč se jídelníček nepodařilo přečíst.
  error: string | null;
}

function describeExtractError(err: unknown): string {
  if (err instanceof SyntaxError) return 'AI vrátila nečitelnou odpověď';
  if (err instanceof Anthropic.APIError) {
    const message = err.message ?? '';
    if (/credit balance/i.test(message)) {
      return 'došly kredity na Anthropic API – je potřeba je dobít v console.anthropic.com';
    }
    if (err.status === 401 || err.status === 403) {
      return 'Anthropic API odmítlo klíč (ANTHROPIC_API_KEY)';
    }
    if (err.status === 429 || err.status === 529 || (err.status ?? 0) >= 500) {
      return 'Anthropic API je teď přetížené nebo nedostupné – zkus obrázek nahrát znovu za pár minut';
    }
    return `Anthropic API vrátilo chybu ${err.status ?? ''}`.trim();
  }
  return 'AI se nepodařilo zavolat';
}

async function extractMenu(imageBuffer: Buffer): Promise<ExtractResult> {
  try {
    const client = new Anthropic();
    const base64 = imageBuffer.toString('base64');

    const response = await client.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/webp', data: base64 },
            },
            {
              type: 'text',
              text: `Analyzuj tento obrázek týdenní nabídky jídel. Vrať POUZE validní JSON v tomto formátu, nic dalšího:
{"days":[{"day":"Pondělí","date":"YYYY-MM-DD","meals":[{"name":"Název jídla","price":145}]}]}

Pravidla:
- Každé jídlo patří přesně k tomu dni, pod kterým je na obrázku vytištěné. NIKDY neposouvej jídla mezi dny.
- Pokud je u některého dne uvedeno, že se nevaří / je zavřeno (např. „nevaříme", „dnes nevaříme", „zavřeno"), tento den do výstupu VŮBEC nezařazuj a jeho jídla si nevymýšlej ani nepřebírej z jiných dnů.
- Do výstupu zařaď jen dny, které mají alespoň jedno skutečné jídlo. Text jako „nevaříme" nebo „zavřeno" není jídlo.
- Pokud datum NENÍ na obrázku, nech pole "date" prázdný řetězec "". Nikdy nevymýšlej datumy, které na obrázku nejsou.
- Cenu uveď jako číslo bez Kč.`,
            },
          ],
        },
      ],
    });

    for (const block of response.content) {
      if (block.type === 'text') {
        const text = block.text.trim();
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const menu = JSON.parse(jsonMatch[0]) as WeeklyMenu;
          if (!Array.isArray(menu.days)) {
            return { menu: null, error: 'AI vrátila nečitelnou odpověď' };
          }
          if (menu.days.length === 0) {
            // Uložit i prázdnou nabídku (např. celý týden zavřeno), ale upozornit admina.
            return { menu, error: 'AI v obrázku nenašla žádná jídla' };
          }
          return { menu, error: null };
        }
      }
    }
    console.error('[upload] extractMenu: odpověď AI neobsahuje JSON');
    return { menu: null, error: 'AI vrátila nečitelnou odpověď' };
  } catch (err) {
    console.error(
      '[upload] extractMenu selhalo:',
      err instanceof Error ? `${err.name}: ${err.message}` : err
    );
    return { menu: null, error: describeExtractError(err) };
  }
}

export async function POST(req: NextRequest) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
  }

  const formData = await req.formData();
  const file = formData.get('file') as File;
  const type = formData.get('type') as string;
  const week = formData.get('week') as string | null;

  if (!file || !type) {
    return NextResponse.json({ message: 'File or type not provided' }, { status: 400 });
  }

  if (type === 'weekly') {
    if (!week || !isValidWeekKey(week)) {
      return NextResponse.json(
        {
          message:
            'Pro týdenní nabídku je nutné zadat platný týden (pondělí ve formátu YYYY-MM-DD).',
        },
        { status: 400 }
      );
    }
  }

  const imageBuffer = Buffer.from(await file.arrayBuffer());

  if (type === 'weekly') {
    const adminWeek = week!;
    const { menu, error: menuError } = await extractMenu(imageBuffer);
    const detectedWeek = menu ? detectWeekFromMenu(menu) : null;
    const effectiveWeek = detectedWeek ?? adminWeek;

    const filename = `weekly-${effectiveWeek}.webp`;
    await saveFile('menu', filename, imageBuffer);
    const url = getPublicUrl('menu', filename);

    let menuSaved = false;
    if (menu) {
      const fullText = menuToText(menu);
      const altText = createAltText(fullText);
      await query(
        `INSERT INTO weekly_menu (week_start, data, full_text, alt_text)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (week_start) DO UPDATE SET data = $2, full_text = $3, alt_text = $4`,
        [effectiveWeek, JSON.stringify(menu), fullText, altText]
      );
      menuSaved = true;
    } else {
      await query(
        `INSERT INTO weekly_menu (week_start, data)
         VALUES ($1, '{"days":[]}'::jsonb)
         ON CONFLICT (week_start) DO NOTHING`,
        [effectiveWeek]
      );
    }

    return NextResponse.json({
      url,
      menuSaved,
      menuError,
      adminWeek,
      detectedWeek,
      effectiveWeek,
      rerouted: detectedWeek !== null && detectedWeek !== adminWeek,
    });
  }

  const filename = `${type}.webp`;
  await saveFile('menu', filename, imageBuffer);
  const url = getPublicUrl('menu', filename);
  return NextResponse.json({ url, menuSaved: false });
}
