// FOOD-SECOND-TRY-BE: counted and not chosen by scripts/brand-foods/brand-words.ts, from USDA's Branded Foods of 2026-10-29
// (public domain). Do not edit by hand.
/** Words of brands that are one letter from a food's ("pantry", "gardein"), so the spelling fix would change them. */
export const BRAND_WORDS: ReadonlySet<string> = new Set(
  (
    'abbots abeles advanced americana atlantica backer bailey bakeri bakerly balanced bandana ' +
    'barbeque barcel barnana barney basque beacon benders berger better bitten blanca bolder ' +
    'borden brandt breaking brewer brewers butler buttered buttes candles canela caramelo centro ' +
    'cheesy cheeze cheezy chicka chilli chimes chivers chocolat chocolatey chocolats chomps ' +
    'chopper cinnabon classica commerciale concorde condimentos confectionary connection cookin ' +
    'corner cornet county crawfish creamery created crider crisco cruncha culture cultures desert ' +
    'dofino dulcet easter eggland eternal farmer finders flavours fleurs flying formusa freezer ' +
    'frenchy fresca fresha freshco frieda friedl friend frisco fronen fruita frusion frutta ' +
    'fuzion garber gardein gelati goldon graces grande grandy grazed greene grille grillo hearth ' +
    'herban indiana industria industrias inland italia italiana italiano juiced keeler kretschmar ' +
    'lamagna latina laurie matzoh matzot medlee melona mexicana mexicano miller mullen munster ' +
    'nativo natura naturale natured naturi nektar oliver olivos oloves organico pacifica packer ' +
    'packers paisley palate pantry pastai perfecti petits piazza picnik pipcorn plated pleasant ' +
    'popper poppers powered presto produce productos produits project prouducts puppie rainbo ' +
    'raison rancho reising rennan roller romana roundy royale russer salada salame salumi sauced ' +
    'savors savorx scramble scrambles selecta shaker shakers shared shaved shelly shorty simmer ' +
    'sinless smartz smoker smokey snackers snackn squared squire stellar sticky stoked storck ' +
    'storer stover stripe stripes stuffer suprema supremo sweeet sweety swerve taster tastes ' +
    'tested toasta triple tropicale turbos twistd wafels walter wesson whisked whitey wholey ' +
    'wixter wright yoghurt'
  ).split(' '),
);
