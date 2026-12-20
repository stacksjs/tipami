import { log } from '@stacksjs/cli'
import { db, sqliteWriteOptions } from '@stacksjs/database'

export async function seedTipamiFeaturesBatch(): Promise<void> {
  await db.transaction(async () => {
    const batch = await db.selectFrom('demo_seed_batches').select('id').where('name', '=', 'tipami-features-v1').executeTakeFirst()
    if (batch)
      return

    const rows = await db.selectFrom('businesses')
      .select(['id', 'slug'])
      .where('deleted_at', 'is', null)
      .execute() as Array<{ id: number, slug: string }>
    const bySlug = new Map(rows.map(r => [String(r.slug), Number(r.id)]))
    if (bySlug.size === 0)
      return

    const stories: Array<{ slug: string, owner: string, headline: string, body: string, dish: string }> = [
      {
        slug: 'nonna-pia',
        owner: 'Elena & Marco Rossi',
        headline: 'Three generations of hand-rolled pasta on Montana Ave',
        body: 'Every morning at 6:30 we mix durum semolina with farm eggs from Ojai and roll the tajarin by hand. No commissary shortcuts, no delivery markups.',
        dish: 'Tajarin al Tartufo',
      },
      {
        slug: 'little-bird-ramen',
        owner: 'Kenji Takahashi',
        headline: '18-hour broths simmered in small batches',
        body: 'We opened Little Bird so neighbors could eat a steaming bowl of tare and handmade noodles at counter prices without waiting an hour in traffic.',
        dish: 'Spicy Miso Ramen',
      },
      {
        slug: 'marisol-cocina',
        owner: 'Marisol & Sofia Reyes',
        headline: 'Heirloom Oaxacan corn milled fresh every morning',
        body: 'Our nixtamal comes from family farms in Oaxaca and our moles roast for two days. Come hungry and share plates across the table.',
        dish: 'Mole Negro Enchiladas',
      },
      {
        slug: 'fog-and-filter',
        owner: 'Hannah & Devon Park',
        headline: 'Light-roast coffee and laminated cardamom buns',
        body: 'We bake one small batch of sourdough pastries before sunrise and put any leftovers into evening Rescue Bags so nothing good is ever wasted.',
        dish: 'Cardamom Morning Bun',
      },
      {
        slug: 'osteria-wupperbogen',
        owner: 'Luca & Chiara Conti',
        headline: 'Familienküche an der Wupper seit 2016',
        body: 'Bei uns wird der Pastateig jeden Vormittag frisch gezogen und die Tomaten kommen direkt aus Kampanien. Für Stammgäste gibt es nach 5 Bestellungen 50% Rabatt.',
        dish: 'Tagliatelle al Ragù',
      },
      {
        slug: 'baeckerei-morgenrot',
        owner: 'Meisterin Katrin & Jonas Weber',
        headline: 'Langzeitgeführtes Sauerteigbrot aus dem Steinofen',
        body: 'Unsere Teige ruhen 36 Stunden mit Bioland-Mehl aus der Region. Was abends im Regal bleibt, packen wir frisch in unsere Retter-Tüten.',
        dish: 'Bergisches Krustenbrot',
      },
      {
        slug: 'zur-schwebenden-laterne',
        owner: 'Familie Bergmann',
        headline: 'Ehrliche bergische Küche im Herzen von Wuppertal',
        body: 'Seit zwei Generationen kochen wir mit Kartoffeln und Gemüse vom Niederrhein. Am liebsten teilen unsere Gäste eine große Pfanne gemeinsam am Tisch.',
        dish: 'Bergische Panhas-Pfanne',
      },
      {
        slug: 'pizzeria-muehlenrad',
        owner: 'Matteo & Anna Bellini',
        headline: '48-Stunden-Teig aus dem Holzofen in Gescher',
        body: 'Unser Ofen brennt mit Buchenholz aus dem Münsterland. Bestellt gern als Gruppe über verschiedene Handys und zahlt einfach getrennt.',
        dish: 'Pizza Diavola',
      },
    ]

    for (const s of stories) {
      const id = bySlug.get(s.slug)
      if (!id)
        continue
      await db.unsafe(`
        UPDATE businesses
        SET owner_name = CASE WHEN TRIM(owner_name) = '' THEN ? ELSE owner_name END,
            story_headline = CASE WHEN TRIM(story_headline) = '' THEN ? ELSE story_headline END,
            story_body = CASE WHEN TRIM(story_body) = '' THEN ? ELSE story_body END,
            owner_favorite_dish = CASE WHEN TRIM(owner_favorite_dish) = '' THEN ? ELSE owner_favorite_dish END
        WHERE id = ?
      `, [s.owner, s.headline, s.body, s.dish, id]).execute()
    }

    // 5-stamp -> 50% off loyalty cards on flagship partners
    const stampSlugs = [
      'nonna-pia',
      'little-bird-ramen',
      'marisol-cocina',
      'osteria-wupperbogen',
      'baeckerei-morgenrot',
      'zur-schwebenden-laterne',
      'pizzeria-muehlenrad',
    ]
    for (const slug of stampSlugs) {
      const id = bySlug.get(slug)
      if (!id)
        continue
      await db.unsafe(`
        UPDATE businesses
        SET loyalty_target_stamps = CASE WHEN loyalty_target_stamps = 0 THEN 5 ELSE loyalty_target_stamps END,
            loyalty_reward_percent = CASE WHEN loyalty_reward_percent = 0 THEN 50 ELSE loyalty_reward_percent END
        WHERE id = ?
      `, [id]).execute()
    }

    // Surplus Rescue Bags ("Too Good To Go" / Retter-Tüten)
    const rescueBags: Array<{
      slug: string
      title: string
      description: string
      originalPriceCents: number
      rescuePriceCents: number
      quantity: number
      pickupStart: string
      pickupEnd: string
      tags: string[]
    }> = [
      {
        slug: 'fog-and-filter',
        title: 'Closing Bakery & Croissant Rescue Bag',
        description: '4 to 5 fresh morning pastries, sourdough buns, or loaves baked today.',
        originalPriceCents: 1800,
        rescuePriceCents: 599,
        quantity: 6,
        pickupStart: '16:30',
        pickupEnd: '18:00',
        tags: ['vegetarian'],
      },
      {
        slug: 'nonna-pia',
        title: 'Fresh Pasta & Focaccia Surprise Bag',
        description: 'End-of-service portions of house pasta, warm focaccia, and seasonal antipasti.',
        originalPriceCents: 2400,
        rescuePriceCents: 799,
        quantity: 4,
        pickupStart: '20:30',
        pickupEnd: '21:30',
        tags: ['vegetarian'],
      },
      {
        slug: 'little-bird-ramen',
        title: 'Chef Closing Ramen & Sides Bag',
        description: 'Rich broth, handmade noodles packed separately, plus crispy gyoza from tonight.',
        originalPriceCents: 2100,
        rescuePriceCents: 750,
        quantity: 3,
        pickupStart: '20:45',
        pickupEnd: '21:45',
        tags: [],
      },
      {
        slug: 'baeckerei-morgenrot',
        title: 'Abend-Brottüte aus dem Steinofen',
        description: 'Ein frisches Sauerteigbrot plus Brötchen und süßes Gebäck vom heutigen Backtag.',
        originalPriceCents: 1500,
        rescuePriceCents: 490,
        quantity: 7,
        pickupStart: '17:30',
        pickupEnd: '19:00',
        tags: ['vegetarian'],
      },
      {
        slug: 'osteria-wupperbogen',
        title: 'Pasta & Focaccia Retter-Tüte',
        description: 'Zwei liebevoll verpackte Portionen aus der Abendküche zum Retter-Preis.',
        originalPriceCents: 2200,
        rescuePriceCents: 690,
        quantity: 4,
        pickupStart: '20:30',
        pickupEnd: '21:30',
        tags: ['vegetarian'],
      },
      {
        slug: 'kaffeehaus-nordbahn',
        title: 'Kuchen & Gebäck Überraschungstüte',
        description: 'Hausgebackene Kuchenstücke, Zimtschnecken und belegte Brote zum Feierabend.',
        originalPriceCents: 1400,
        rescuePriceCents: 450,
        quantity: 5,
        pickupStart: '17:00',
        pickupEnd: '18:30',
        tags: ['vegetarian'],
      },
    ]

    for (const bag of rescueBags) {
      const id = bySlug.get(bag.slug)
      if (!id)
        continue
      await db.unsafe(`
        INSERT INTO surplus_bags
          (uuid, business_id, title, description, original_price_cents, rescue_price_cents, quantity_total, quantity_remaining, pickup_start, pickup_end, dietary_tags, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `, [
        crypto.randomUUID(),
        id,
        bag.title,
        bag.description,
        bag.originalPriceCents,
        bag.rescuePriceCents,
        bag.quantity,
        bag.quantity,
        bag.pickupStart,
        bag.pickupEnd,
        JSON.stringify(bag.tags),
      ]).execute()
    }

    await db.insertInto('demo_seed_batches').values({ name: 'tipami-features-v1' }).execute()
    log.info('Seeded Tipami restaurant stories, 5-stamp loyalty cards, and rescue bags')
  }, sqliteWriteOptions())
}
