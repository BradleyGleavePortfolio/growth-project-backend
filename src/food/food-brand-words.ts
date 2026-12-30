// FOOD-SECOND-TRY-BE: counted and not chosen by scripts/brand-foods/brand-words.ts, from USDA's Branded Foods of 2026-10-29
// (public domain): words the spelling fix would change. Do not edit by hand.
/** Words many brands write in the names of their foods ("string" cheese, no "spring"; "latte", no "late"). */
export const PACK_WORDS: ReadonlySet<string> = new Set(
  (
    'balanced barbeque barn baste beary beast beefy bees bella belle bend better bleu blush board ' +
    'boil bola bons braided brea brite butta buttered calm card char chee chees cheesy cheeze ' +
    'cheezy chic chik chilli china chocolat chocolatey chocolaty chun coal coney cooke cooker ' +
    'cored crawfish creamery crme delhi dilly easter edged enhancer entre farmer file flavour ' +
    'flavoured float flor fluff force forte freezer fresca frost gain garam gran grande gray ' +
    'grown halved handi hearth herby hors india italia italiano jalapeo james jell latin latte ' +
    'lilly limon liter live loaves lots macarons malta marbled marsh mates meaty metal mexicana ' +
    'milled mist nana nestl pain pantry party past pastel pasty patch peachy petit picked pint ' +
    'plank plump plush poker popper poppers powered puffy riced ridged rough salame sauced savor ' +
    'scramble seedy shady shape shapes shaved shine shot shots silky simmer sized slime smokey ' +
    'snackers snak sock some spin sport stage steam stickers sticky string stripes sunday ' +
    'tamarindo tarte thank thing three tipsy trip triple turbo tyme verry what witch'
  ).split(' '),
);
/** Words the brands of 5 or more foods hold ("gardein", no "garden"). */
export const BRAND_WORDS: ReadonlySet<string> = new Set(
  (
    'abbot abbots abeles advanced americana atlantica backer bailey baird baits baken bakeri ' +
    'bakerly balanced band bandana barbeque barcel barn barnana barney basque beacon beano beary ' +
    'bees bella belle bello bemar bend benders benet berger beta better bien bitsy bitten blake ' +
    'blanca blass bleu blume board bola bolder bond bonne boone bora borden botto brad brads ' +
    'brandt brass brea breaking brewer brewers brite brot brush bryan burns busch butler buttered ' +
    'buttes cady cain candles canela caramelo carib caro centro char chee cheesy cheeze cheezy ' +
    'chic chica chicka chilli chimes chin china chipz chirp chivers chocolat chocolatey chocolats ' +
    'chomp chomps choo chopper chun cinnabon claim classica cliff commerciale concorde ' +
    'condimentos coney confectionary connection conte cookin corner cornet county crawfish ' +
    'creamery created crider crisco cruncha culture cultures datel delhi dere desert dietz dilly ' +
    'diner dofino dover dulcet easter eggland eternal farin farma farmer farmo fied finders finer ' +
    'fiore firma fisch flava flavours fleurs flor fluff flying foodi force forge formusa forte ' +
    'fred freezer frenchy fresca fresha freshco frieda friedl friend frisco fronen frost fruita ' +
    'frusion frut frutta fuzion garber gardein gelati glean goldon goode goody gorge graces gran ' +
    'grande grandy gray grazed greene grille grillo grown handi handy hardy hart hearth herban ' +
    'india indiana industria industrias inland italia italiana italiano james jell juiced keeler ' +
    'kretschmar laird lamagna later latin latina latte lauri laurie lees lena leon lilly live ' +
    'lovin lowe madi madre malta mame mano marked marko marsh mates matzoh matzot mayon maypo ' +
    'maysa medal medlee melona membr meta mexicana mexicano milka mille miller minit mist moca ' +
    'morin mullen munster muse nana nativo natura naturale natured naturi nektar oliver olivos ' +
    'oloves once organico overt pacifica packer packers packo pain paisley palate pampa pantry ' +
    'party pasa pastai pasty patch patek patel peaks pease perfecti petit petits piana piazza ' +
    'picnik pinar pino pint pipcorn plated pleasant plump pont popper poppers porky powered ' +
    'presto prods produce productos produits project prost prouducts puppie rainbo raise raison ' +
    'rancho read reale regal reising rennan robot roller romana rosen rosie roundy rouse royale ' +
    'russer sable salada salame salti salumi sauced savor savors savorx schr scramble scrambles ' +
    'sears seedz selecta sell serv shade shady shaker shakers shan shape shar shared shaved ' +
    'shelly shine shor shorty shot shots silky simmer sinless sized sjams slime smartz smoker ' +
    'smokey snackers snackn snak some soon spin spitz sport spry squared squire stage stat steam ' +
    'steep stellar sticky stok stoked storck storer stover stripe stripes stuffer suprema supremo ' +
    'sweeet sweety swerve taoro tast taster tastes tested thank thing think thinz three tipsy ' +
    'toasta tonya topos topps trip triple tropicale turbos twistd tyme valle vela wafels walter ' +
    'wesson what whisked whitey wholey wichy wilde wixter wright yello yoghurt'
  ).split(' '),
);
