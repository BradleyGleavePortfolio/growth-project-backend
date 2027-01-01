/**
 * PROTEIN-SEARCH-BE: the brands a protein food is searched by, counted and not chosen, from USDA's Branded Foods of 2026-10-29
 * (public domain). Do not edit by hand.
 */
import { BRAND_WORDS, PACK_WORDS } from './food-brand-words';
import { correctWord, foldWord, type FoodVocabulary } from './food-spelling';

/**
 * The words of five letters or more in the brands of five or more foods with 10 g of protein in a serving, a quarter of their
 * calories or more from it, that are sold as a protein food, a shake, a yogurt or a milk, and are a quarter or more of the
 * brand's foods; without the words our own catalog knows.
 */
const PROTEIN_BRANDS = (
  'activia advant advantedge alani aloha alpina anabar ascent barebells bestself bipro bucked ' +
  'builder builders built bulletproof carbmaster carbrite cellucor chike chilly chocorite ' +
  'designer detour dymatize ehrmann ellenos equate essntl evolve fairlife finish fitcrunch ' +
  'fitjoy fitness flourish formulas fortress foundation friendship fulfil genceutic genius ' +
  'gevina ghost glucerna grenade helios hunger icelandic iconic ignite incogmeato integrated ' +
  'iqbar isopure jarrow jocko kaged kalypso kiito killa labrada legendary lindora ' +
  'lindoranutrition luckybar musclepharm muscletech myoplex natreve naturade naturi nitro nogii ' +
  'norman nostimo nounos nutricost nutrisystem nutritionals oatmega ohyeah optimum orgain peaks ' +
  'performix philos phorm pillars plantfusion plenti powerbar powerful premier prevention ' +
  'probar proganics promax proteinplus proteins protes proyo puori purefit quest recover rlife ' +
  'rockin shanti shared shrewd sidehill siggi simplyprotein sinfit slate slingshot smari ' +
  'smashpack sport sports stronger stryve supplements swell syntha think thinkthin transformhq ' +
  'trublend viking voskos wallaby wellness wunder'
).split(' ');

/**
 * The brands without such a word of which three in ten foods and five or more have 8 g of protein in a serving, a sixth of their
 * calories from it: bars, shakes, yogurts, snacks and cereals, and no meat, no fish, no cheese and no meal.
 * One name is left out by hand: rule C-6 bars its word (test/c6-server-prompts.spec.ts).
 */
const PROTEIN_NAMES = (
  '22 days,abbott eas,amazing grass,aruj,ataq,atkins,b more organic,baken ets,balance, ' +
  'battenkill valley creamery,bavarian meats,beaver street fisheries,best bar ever, ' +
  'betterbody foods pbfit,boons,boost,bright bar,brooklyn biltong,bsn,buena vista,buff bake,c f, ' +
  'cando keto krisp,carnation breakfast essentials,cass clay creamery,catalina crunch, ' +
  'cattaneo bros,cattlemans cut,caveman,cedar hills,chefs cut,chobani,chomps,clif bar, ' +
  'clif whole lotta,clio snacks,clover organic farms,clover sonoma,core power, ' +
  'country archer,cultured snacking,dannon light fit,dannon oikos,darigold, ' +
  'digiorno rising crust,divine bovine jerky,dnx,driftwood dairy,dukes,durham ranch, ' +
  'earnest eats,eas,elli,energy cubes,ensure,epic,essenhaus,exo,extend,fage,farmers cow, ' +
  'field trip,finaflex,five acre farms,flapjacked,flock,friendly farms,fuel for fire, ' +
  'fusion jerky,g day,g2g,garden of life,gfb,gilardi,glenwood snacks,gnc,golden creme, ' +
  'golden nest,golden valley natural,goldrush,gomacro,gone rogue,good snacks,goodles,gossner, ' +
  'greek gods,green mountain creamery,green valley creamery,health harvest, ' +
  'health warrior organic,hilo life,hmr,hood simply smart,horizon organic,howards,hty,inn maid, ' +
  'intermountain natural,iowa smokehouse,iwon organics,j k distributors,jack links, ' +
  'jimmys healthy,joy bol,juniper valley,justines,kalahari biltong,kalona supernatural,kashi go, ' +
  'kashi sales,kays naturals,kemps select,ketologic,khazana,kiss my keto,kitu super coffee, ' +
  'kize concepts,kleinpeter farms dairy,kodiak,koia,krave,kuli kuli,la yogurt,lawless jerky, ' +
  'lean body,lekithos,lenny larrys,life choice,lifeway,light fit,lilly,link snacks,livity, ' +
  'lorissas kitchen,love good fats,luna,lupii,magic spoon,maia,maple hill creamery,matador,mct, ' +
  'meijer nutrisure,met rx,michigan,mighty organic,mingua beef jerky,monogram meat snacks, ' +
  'moon cheese,mountain dairy,mountain high,munk pack,muscle milk,n cks,nancys,nardone bros, ' +
  'new primal,no cow,no yolks,noga dairy,noosa,normans dairy,norr organic,nugo,nutrament,nuttzo, ' +
  'oats overnight,oberto classics,oberto sausage,oh yeah,oikos,old trapper smoked,olly, ' +
  'one plant,organic valley fuel,ostrim,owyn,pacific gold,paleo ranch,parm crisps, ' +
  'pennsylvania dutch,perfect bar,perfect keto,performance inspired,perky jerky,pescavore,pirq, ' +
  'popcorners flex,power crunch,pr bar,praseks distributing,promised land dairy,protein2o, ' +
  'pulse records,pure protein,quantum,rap,ratio,raw rev glo,ready,red top reserve,redcon1, ' +
  'refocus hpv,remedy organics,righteous felon,rightrice,rise,ross products division,rxbar, ' +
  'santa barbara bar,schwans food service,shamrock,siggis,slim jim,smoking gun jerky, ' +
  'snowville creamery,south beach diet,soylent,special k,springfield creamery,sprout living, ' +
  'square organics,stonyfield farm,stonyfield organic,straus family creamery,super coffee, ' +
  'super one,supreme protein,sweetwood smokehouse,tejari,three wishes,threeline imports, ' +
  'tigers milk,tillamook country smoker,tillamook creamery collection,tone it up,too good, ' +
  'tracy anderson clear,trails best,truth bar,two farms,two good,union,unite,vega,vigils, ' +
  'wasatch,wella bar,whisps,white mountain,wickes agriculture,wild river,wilde,wolo, ' +
  'world kitchens,yo gusto,yocrunch yopa,yoplait,yq yoplait,yulu,zen monkey,zing,zoi, ' +
  'zone perfect'
).split(/, ?/);

/** The words in the brands of ten or more foods with 8 g of protein that our own catalog and BRAND_WORDS do not know. */
const KNOWN_BRANDS = (
  'aarons abruzzo acme acquisition acres adaptable advancepierre again ahold aidells alfresco ' +
  'alimentation alimenticios alpha alpine alta alvarado americas amish amore amylu amys ancient ' +
  'andrea angelos angus annies applegate aprons aqua arctic armour artagnan artisan artisola ' +
  'aryzta asia asian associates association augason aunt authentic avenue bakers balduccis ball ' +
  'banquet bantry banza barber bare barilla baron bashas basket batch beanery beauty beechers ' +
  'beetnik belgioioso bellatoria bellisio belvita beretta bertolino bertolli beyond bianco ' +
  'bibigo bilinskis bioitalia birds bistro blakes blount boars bobos bobs boca bold boscos boss ' +
  'boulder bourbon bowl bowls boys brakebush brandless breakstones brew brgr bridges bridgford ' +
  'bristol brook brookshires brothers bubba buddies buddig buitoni bumble burgers bushs busseto ' +
  'butcher butchers butchs butterball byerlys cabo cabos cabot cadia cafe cajun callenders camp ' +
  'campbells canada canning canyon cape captain carando cardenas cargill caribbean carl ' +
  'carolina casa caseys castle catch cattle caulipower cave cecco cedarlane celentano celestial ' +
  'cello cena censea central centrella certified changs chanticlear charcutnuvo charleys ' +
  'charlies chef cher chestnut chilis chuan circle circus citterio city clean clearly coast ' +
  'coastal cobblestreet coborns coburn colavita coleman coles collective columbus comfort ' +
  'compleats completely conagra conchita connies conservas cooperative copper corkys couche ' +
  'counting cove coxs cozzis crack craft crafted crafters crate cravers crazy creations ' +
  'creative creek creminelli criders crossing crowley crown crystal cucina cudahy cuisine ' +
  'cuizine culinaria culinary culinevo cumberland cure custom daily dailys dairies daisy dakota ' +
  'daniele daniels danone dans daring daves david davis dean deans dearborn delallo delhaize ' +
  'delight delights delimex delish della dena denmark dente depalo devour dierbergs diestel ' +
  'digital dining dino dist district dixie dodge dolores doreens drafthaus dragon duca ducktrap ' +
  'eagle earth earthly east easy eating eatingwell echo eckrich eclipse eden eleven ellios ' +
  'elliotts emblem emmi empire empires encore enjoy enterprise enterprises erickson essential ' +
  'esti etais evans evergood everyday evol evolution excellence explore export express extracts ' +
  'fair fairway falls famous fara faraon fare fareway farmington farmland farmrich favorites ' +
  'feast feel ferris festival fieri fiesta filippo finest finlay fiorucci first fischers fisher ' +
  'fishermans fishin fishpeople fixin flatbread flatbreads flip folks fond foodtown fork foster ' +
  'franklin fratelli frederiks freedoms fremont freschetta freshness fricks fridays fridge ' +
  'friends frigo frontera galbani gather gefen geisha gems genji genova giant gilbert gilberts ' +
  'ginos giovanni global gloucester glutenfreeda goodness goods gortons gourmet goya grab grace ' +
  'grainful grand greenfield greenwise gretchens grillers grocers guaranteed gulf habor haggen ' +
  'hampton handmade hannaford hanover happi happy harbor harmons harris harrys harvestland ' +
  'hatch hatfield hawaiian hawk head hearthside heinens hello hemp hempler hemplers henry ' +
  'herdez heritage hero heron hersheys hickory hidden highway hiland hillshire hodo hoffy ' +
  'hofmann holdings hollandia holmes holten homegrown homestead homestyle honeysuckle hungry ' +
  'iberia import importing impossible incorporated industries infusions ingles ingredients ' +
  'innovasian inspirations interstate investments isernios italy jacks jarlsberg jennie jewel ' +
  'jimmy joes johns johnsonville jones jons jose joseph juanitas juicy julia just kahiki kamps ' +
  'kayem kentucky kettle kevins keystone kidfresh killer kind kings kingsford kiolbassa ' +
  'kirkwood kite klements knudsen koch kosher kountry kowalski kowalskis krakus kroger krusteaz ' +
  'label lakes lala lancaster lance landshire larabar laura lauras lavorazione legacy legend ' +
  'lenta leonettis libbys lidl lifetime lightlife limited linda liner lipari lloyds local loma ' +
  'lotzza louisa louisiana lowes lucerne lucia lucias luigi lunchables lunds luvo lycha lynn ' +
  'main maine make mama mamamancinis manda manischewitz manitoba mantias manufacturer marcela ' +
  'margaritaville margherita marianos marie marine marketing marketplace markets marketside ' +
  'mart martin martino mary marys master matlaws mays mccormick mcdougalls mcilhenny meadow ' +
  'meals mealtime media mediterranean members metropolitan meyer michael michelinas microsteam ' +
  'mifroma miguel mikes milford mill millers mississippi mizkan modern monte moran moreys ' +
  'morning morningstar motzza mowi muller murrys name naples nash nathans national natures ' +
  'neighborhood nesquik nestl nevada newmans newport nice nicks night niman noosh norbest ' +
  'nordica north nuovo nutiva oceans odoms odyssey oink olli ones open operating operative orca ' +
  'osco owens packing pada palermo palermos panamei panapesca panera park parks parla ' +
  'pastificio patrick paul pauls pearl pearson penn peps perdue pescanova pete phillips philly ' +
  'pics pictsweet pier pierre piggly pigs pilgrims pinnacle pizzeria place plainville planet ' +
  'planters plantiful plumrose polar pools port portside positive praegers prairiefresh ' +
  'preferida preferred premio prep pressery price pride prima primo prince private prize ' +
  'producer productions progresso promise provision provisions publix pulmuone purely purnells ' +
  'quality quercia quisling quorn raleys rana rancher raos rayberns rays realgood rebbl redneck ' +
  'redners reds regions reiter renaissance republic resers restaurants reynaldos richards ridge ' +
  'right ripple rite riverside riviana road robert roberts roche rock roland roma romas ronzoni ' +
  'rooted rosies rosina roth roundys rouses rummo runner russ rustichella saags sabor sadaf ' +
  'safe safeway saffron sail salumeria sandras sara sargento sartori sausages save schaller ' +
  'schnuck schnucks schwan schweid scott screamin seabear seaboard seafood seafoods seapak ' +
  'seapoint seas season seasons seattle selection selections sense sensible series services ' +
  'severino seviroli shaws shoebox shop shoppers shoprite shores shoulders shullsburg sicilian ' +
  'sierra silva silver simeks simmons simple simplicity singleton sirena skillets skinny ' +
  'smartmade smithfield smoke smucker snyders soci sola solutions sons soules southwestern ' +
  'spark spartan specialties specialty speedway springs stagg star starbucks starkist stater ' +
  'steakhouse steamfresh stella steves stone stoneridge stores story stouffers strauss ' +
  'sugardale sukhis sunfed sunny sunnyside sunrise sunshine superior supermarkets supervalu ' +
  'surf sushi sushic sustainable sutton swaggertys swift system tabatchnick taglio take tales ' +
  'tampa tard target taste tastee tasty tattooed taylor teddie teeter tenderbroil tennessee ' +
  'teton texas thats thomas tide tinas tirat tizers todays tofts tofurky tolerant tombstone ' +
  'tonnino tonys torn town trader traders trading treasure treasures trident trim troyer true ' +
  'trusted tuscan twin tyson udis ukrops ultra united uptons urban usingers valladolid value ' +
  'vegan veggie veggiecraft verde vermont veroni vietti villa village vine vita vital vitarroz ' +
  'voila vollwerths volpi wahlburgers wakefern walgreens wamplers watchers waterfront waters ' +
  'watson wawa wegmans weis well wellshire wellsley werner west western weyauwega wharf whips ' +
  'wholesome wicked wiggly wimmers winco winland winn wisconsin wise wisepies wismettac wood ' +
  'woodstock works worthington wurst youngs yummi yummy zatarains'
).split(' ');

/** Of the brands above, the words that ten or more other makers write on their own foods: "balance oil", "ready rice". */
const ORDINARY = new Set(
  (
    'ready ghost sports sport boost wellness michigan nitro balance aloha mct friendship rockin ' +
    'fitness rise icelandic zing legendary premier finish epic powerful shamrock'
  ).split(' '),
);

const vocabularyOf = (words: readonly string[]): FoodVocabulary => ({
  rows: 1,
  counts: new Map(words.map((w) => [w, 2])),
  folded: new Set(words.map(foldWord)),
  foodWords: new Set(),
  brandWords: new Set(),
});
const PROTEIN_VOCABULARY = vocabularyOf(PROTEIN_BRANDS);
const ofNames = PROTEIN_NAMES.flatMap((name) => name.split(' ')).filter((w) => w.length > 2);
const KNOWN_VOCABULARY = vocabularyOf([
  ...PROTEIN_BRANDS,
  ...ofNames,
  ...KNOWN_BRANDS,
  ...BRAND_WORDS,
]);
/** "metrx", "corepower": a name in one word. */
const IN_ONE = new Map(
  PROTEIN_NAMES.filter((n) => n.includes(' ')).map((n) => [n.replace(/ /g, ''), n]),
);

/** Whether a word is of a protein brand our catalog does not know ("fairlife"). */
export const isProteinBrand = (word: string) => PROTEIN_VOCABULARY.counts.has(word.toLowerCase());
/** The words of a text that are of the brand of protein foods: "quest", "lenny", "larrys". */
export function proteinBrandWords(text: string): ReadonlySet<string> {
  const words = (
    text
      .toLowerCase()
      .replace(/['’]/g, '')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).filter((w) => w !== 'and');
  const written = ` ${words.join(' ')} `;
  const names = PROTEIN_NAMES.filter((name) => written.includes(` ${name} `));
  return new Set([
    ...words.filter((w) => isProteinBrand(w) || IN_ONE.has(w)),
    ...names.flatMap((name) => name.split(' ')),
  ]);
}
/** Whether the brand of protein foods is typed. A word that is ordinary too is one alone, or beside "protein" or "bar". */
export function isProteinBrandTyped(text: string): boolean {
  const words = [...proteinBrandWords(text)];
  const isAlone = words.length === text.trim().split(/\s+/).length;
  const isBeside = /\b(?:protein|whey|casein|isolate|shakes?|bars?)\b/i.test(text);
  return words.some((w) => !ORDINARY.has(w) || isAlone || isBeside);
}

/** Whether our catalog or the counted words of packaged foods hold a word: then it is no mistake. */
export const isKnownWord = (word: string, { counts, folded }: FoodVocabulary) =>
  counts.has(word) || folded.has(foldWord(word)) || PACK_WORDS.has(word) || BRAND_WORDS.has(word);

/** How often a word stands in our catalog's names when it is an everyday food's. */
const EVERYDAY = 20;
/** Whether a word is of a known brand and of no everyday food: "dannon", and not "greek". */
export const isKnownBrand = (word: string, { counts }: FoodVocabulary) =>
  KNOWN_VOCABULARY.counts.has(word) && (counts.get(word) ?? 0) < EVERYDAY;

/** The everyday food that a word nobody knows is one letter away from: "chiken" is chicken, and no Chike. */
export function everydayFood(word: string, catalog: FoodVocabulary): string | null {
  const food = correctWord(word, catalog);
  return food && (catalog.counts.get(food) ?? 0) >= EVERYDAY ? food : null;
}

/** "bodyfortress", "questbar": a protein brand typed in one with the word before or behind it, with the space between them. */
function inTwo(word: string): string | null {
  for (let at = 3; at <= word.length - 3; at++) {
    const two = [word.slice(0, at), word.slice(at)];
    if (two.some(isProteinBrand)) return two.join(' ');
  }
  return null;
}

/** The brand one letter away from a word. Beside a protein brand in the text it is a word of that one: "core power recovery". */
function brandOf(word: string, text: string, brands: FoodVocabulary): string | null {
  const brand = correctWord(word, brands);
  const typed = proteinBrandWords(text);
  if (!brand || !typed.size) return brand;
  const names = PROTEIN_NAMES.map((name) => name.split(' ')).filter((n) => n.includes(brand));
  return names.some((name) => name.some((w) => typed.has(w))) ? brand : null;
}
/** The protein brand that a word of the text is one letter away from ("farlife", "orgian"), or null. */
export const proteinBrandOf = (word: string, text: string) =>
  brandOf(word, text, PROTEIN_VOCABULARY);

/**
 * The text with each word that nobody knows as the known brand or food one letter away ("carnaton", "kodiac"), and a brand that
 * is typed in one word as it is written ("metrx"), or null when there is none.
 */
export function asKnownBrand(text: string, catalog: FoodVocabulary): string | null {
  const words = text.split(/\s+/);
  const fixed = words.map((word) => {
    const w = word.toLowerCase();
    if (isKnownWord(w, catalog) || KNOWN_VOCABULARY.counts.has(w)) return word;
    const known = IN_ONE.get(w) ?? everydayFood(w, catalog) ?? brandOf(w, text, KNOWN_VOCABULARY);
    return known ?? inTwo(w) ?? correctWord(w, catalog) ?? word;
  });
  return fixed.some((w, i) => w !== words[i]) ? fixed.join(' ') : null;
}
