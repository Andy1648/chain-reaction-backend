// gameLogic.js
// Pure game-state logic for Word Bomb, kept separate from networking so it
// can be unit-tested and reasoned about without a WebSocket in the loop. A
// "game" object here is plain data - the room manager owns the timers and
// broadcasting.
//
// Word Bomb rules: each turn the server picks a random 2-3 letter "combo"
// (a common English letter sequence). The current player must type any real
// word that *contains* that combo, isn't too short, and hasn't been used
// yet. A fresh combo is rolled after every accepted word.

const fs = require('fs');
const path = require('path');

// The dictionary dependency is injected rather than hard-required so the
// test suite can substitute dictionary.mock.js (no network needed) while
// production code (server.js) continues to wire up the real dictionary.js
// unchanged. Defaults to the real module so existing callers don't need
// to change anything.
let { isValidWord } = require('./dictionary');

function _setDictionaryForTesting(mockModule) {
  isValidWord = mockModule.isValidWord;
}

// Difficulty presets. "decreaseEveryNTurns" means the timer drops by 1
// second every N completed turns (across all players, not per-player),
// down to "floorSeconds" as a hard minimum so the game never becomes
// literally impossible. `lives` is the number of timeouts a player can absorb
// before elimination, and is the SINGLE SOURCE OF TRUTH for the heart count the
// client draws (surfaced as `maxLives` in every turn_update). Frontend labels:
// chill -> CHILL, easy -> HARD, medium -> CRAZY, hard -> HELL.
const DIFFICULTY_PRESETS = {
  chill: { startSeconds: 15, decreaseEveryNTurns: 4, floorSeconds: 8, lives: 3 }, // BA1 oct2: 20 -> 15 (no life was lost for ~2 min)
  easy: { startSeconds: 15, decreaseEveryNTurns: 3, floorSeconds: 6, lives: 3 }, // Andy oct10: every tier 3 lives (was 2)
  medium: { startSeconds: 10, decreaseEveryNTurns: 2, floorSeconds: 4, lives: 3 },
  hard: { startSeconds: 7, decreaseEveryNTurns: 1, floorSeconds: 3, lives: 3 },
};

// Fallback only — every preset above carries its own `lives`. Used if a preset
// somehow lacks the field so createGame never yields a 0-life game.
const STARTING_LIVES = 2;
const MIN_PLAYERS_TO_START = 2;

// Hard cap on submitted word length (input hardening). The longest word most
// dictionaries carry is 45 letters; anything past this is garbage. Without the
// cap, a multi-KB all-letters string passes the alphabetic check, the
// Dictionary API call for it fails (over-long URL) and FAILS OPEN, and the
// blob then lives in usedWords - rebroadcast to every player in EVERY
// subsequent turn_update.
const MAX_WORD_LENGTH = 45;

// Curated list of common English letter sequences. A good combo appears in
// lots of words so it's almost always solvable, but still forces the player
// to think. Deliberately a mix of 2- and 3-letter sequences to vary the
// difficulty turn to turn - the shorter ones are gimmes, the 3-letter ones
// bite. Every entry below is a high-frequency sequence with plenty of common
// words containing it; nothing here should ever be a dead end.
const COMBOS = [
  // ---- 2-letter (the easier rolls) ----
  'an', 'er', 'in', 'th', 'ou', 'en', 're', 'on', 'at', 'es',
  'or', 'ti', 'al', 'ar', 'te', 'ne', 'de',
  'st', 'ed', 'nd', 'le', 'se', 'it', 'ch', 'sh', 'ck', 'll',
  'ss', 'ee', 'oo', 'ot', 'et', 'am', 'ad', 'ow', 'ew', 'ay',
  'ly', 'ge',
  // curated batch (2-letter digraphs not already listed; still common)
  'nk', 'mb', 'kn', 'wr', 'ph', 'zz',
  // ---- 3-letter (the ones that make you think) ----
  'ion', 'ing', 'tion', 'ent', 'ant', 'all', 'igh', 'ous', 'ard',
  'age', 'ack', 'ain', 'ast', 'and', 'ill', 'ore', 'ine', 'ate',
  'ide', 'ung', 'ump', 'ock',
  'est', 'ess', 'ear', 'eat', 'ead', 'een', 'our', 'out', 'own',
  'end', 'ick', 'uck', 'eck', 'ash', 'ish', 'ush', 'ight', 'able',
  'tch', 'ter', 'der', 'ver', 'con', 'pre', 'pro', 'ink', 'ank',
  'ake', 'ame', 'ome', 'one', 'ound',
  // curated batch (3-letter; deep word pools, incl. harder clusters for late game)
  'ice', 'ure', 'str', 'scr', 'thr', 'squ', 'dge',
  // ---- expansion batch (each verified to sit in 5+ common high-school words) ----
  // 2-letter (easier rolls): be(before) co(color) me(memory) pe(person) ra(rather)
  // ro(robot) li(little) lo(long) ma(make) mo(money) na(nature) pa(paper) sa(salt)
  // ta(table) un(under) up(super) ur(purple) um(number) ug(sugar) ub(trouble)
  // ig(tiger) ip(slipper) ag(magic) ol(golf) el(elephant)
  'be', 'co', 'me', 'pe', 'ra', 'ro', 'li', 'lo', 'ma', 'mo', 'na', 'pa', 'sa',
  'ta', 'un', 'up', 'ur', 'um', 'ug', 'ub', 'ig', 'ip', 'ag', 'ol', 'el',
  // 3-letter (think harder): ble(trouble) tle(turtle) cle(vehicle) kle(sparkle)
  // ple(simple) ful(beautiful) ment(government) ust(trust) ost(ghost) ist(artist)
  // old(told) ild(building) und(ground) orn(popcorn) ern(pattern) oat(throat)
  // oad(upload) oot(tooth) ool(school) oom(mushroom) oon(balloon) eep(sheep)
  // eed(indeed) eel(wheel) eet(street) ail(email) air(chair) oin(appoint)
  // oil(toilet) unk(chunk) unt(count) orm(uniform) ort(report) ord(record)
  // ark(shark) arm(charm) art(heart) amp(champ) ang(change) ong(strong)
  'ble', 'tle', 'cle', 'kle', 'ple', 'ful', 'ment', 'ust', 'ost', 'ist',
  'old', 'ild', 'und', 'orn', 'ern', 'oat', 'oad', 'oot', 'ool', 'oom', 'oon',
  'eep', 'eed', 'eel', 'eet', 'ail', 'air', 'oin', 'oil', 'unk', 'unt', 'orm',
  'ort', 'ord', 'ark', 'arm', 'art', 'amp', 'ang', 'ong',
  // ---- night/content-expand batch ----
  // Machine-generated + filtered by comboExpand.js: every entry below was scanned
  // against botWords.txt (the bot's ~18k common-word corpus) and kept ONLY if it
  // appears in >=40 of those words — a floor ~5x stricter than the easiest combo
  // already shipping ('kle'), so each is comfortably solvable. Deduped vs all of
  // the above. Rerun `node comboExpand.js` to regenerate/extend under the rule.
  // 2-letter (high-frequency): ng(using) nt(contact) ri(price) io(motion) ic(which)
  // is(this) ns(insurance) la(last) ve(have) di(did) ca(can) ce(service) ea(search)
  // si(site) rs(first) tr(travel) to(top) ac(contact) as(was) he(the) ec(because) il(will)
  'ng', 'nt', 'ri', 'io', 'ic', 'is', 'ns', 'la', 've', 'di', 'ca', 'ce', 'ea',
  'si', 'rs', 'tr', 'to', 'ac', 'as', 'he', 'ec', 'il',
  // 3-letter (deep pools): tio(nation) ati(ratio) ers(others) ons(seasons) res(rest)
  // tin(rating) ted(united) men(moment) tra(travel) nce(since) tor(store) com(company)
  // ect(subject) ive(active) cti(section) ica(american) rat(rate) ste(system) sta(state)
  // lin(online) ies(movies) tic(article) rin(during) per(super) int(into) min(minute)
  // ran(orange) nte(internet) sti(still) her(other) iti(condition) nti(until) rea(read)
  // red(credit) eri(american) for(forest) cal(local) les(sales) anc(dance) che(check)
  // enc(science) din(reading) lan(plan) ins(inside) ity(city) dis(distance) the(other) era(general)
  'tio', 'ati', 'ers', 'ons', 'res', 'tin', 'ted', 'men', 'tra', 'nce', 'tor',
  'com', 'ect', 'ive', 'cti', 'ica', 'rat', 'ste', 'sta', 'lin', 'ies', 'tic',
  'rin', 'per', 'int', 'min', 'ran', 'nte', 'sti', 'her', 'iti', 'nti', 'rea',
  'red', 'eri', 'for', 'cal', 'les', 'anc', 'che', 'enc', 'din', 'lan', 'ins',
  'ity', 'dis', 'the', 'era',
  // ---- content-expand batch 2 (vetted vs botWords.txt, ≥100-word pools) ----
  'pr', 'ie', 'ni', 'ia', 'mi', 'ct', 'om', 'ts', 'nc', 'ha', 'rt', 'us', 'po', 'ho', 'em', 'ai', 'hi', 'vi', 'su', 'os', 'ci', 'so', 'fi', 'ut', 'mp',
  'nal', 'nde', 'ina', 'nts', 'tri', 'nes', 'tiv', 'gra', 'ali', 'lat', 'lle', 'ere', 'rec', 'ove', 'tur', 'ssi', 'man', 'sio', 'cha', 'oun', 'ari', 'act', 'abl', 'par', 'lit', 'ten', 'ens', 'ces', 'ian', 'ona', 'ell', 'omp', 'cat', 'ans', 'ass', 'ele', 'mar', 'ial', 'ren', 'sto', 'ire', 'rie', 'are', 'ner', 'son', 'ton', 'ont', 'tat', 'tes', 'den', 'ili', 'nta', 'han', 'pla', 'ori', 'har', 'ght', 'car', 'lly', 'ors', 'eme', 'ite', 'ser', 'eve', 'nat', 'kin', 'rac', 'tan', 'ses', 'ind', 'ric', 'spe', 'tal', 'nin', 'ani',
  // ---- content-expand batch 3 (vetted vs botWords.txt; 2-letter pool>=80, 3-letter pool>=50) ----
  'ir', 'id', 'ap', 'iv', 'sp', 'im', 'ke', 'pl', 'no', 'bl', 'ba', 'ab', 'sc', 'bo', 'ul', 'ex', 'tu', 'da', 'cr', 'bi', 'op', 'wa', 'ry', 'rd', 'gr', 'ga', 'pi', 'ty', 'fo', 'tt', 'cl', 'ep', 'oc', 'we', 'do', 'rr', 'va', 'cu', 'od', 'fe', 'br', 'ev', 'ds', 'gi', 'ls', 'au', 'bu', 'ru', 'rm', 'wi',
  'sin', 'mat', 'mon', 'app', 'shi', 'sse', 'por', 'des', 'ert', 'ini', 'ndi', 'log', 'mer', 'edi', 'ler', 'ves',
  'ber', 'cor', 'pri', 'tte', 'ria', 'ris', 'pos', 'eas', 'lar', 'lic', 'rit', 'sed', 'war', 'gen', 'ven', 'ile',
  'oll', 'ita', 'rti', 'lis', 'inc', 'ici', 'ger', 'sur', 'cre', 'exp', 'ree', 'chi', 'col', 'ise', 'nge', 'eli',
  'she', 'als', 'tro', 'tre', 'ngs', 'att', 'ato', 'ene', 'ary', 'mpl', 'rep', 'olo', 'ale', 'ded', 'nst', 'pen',
  'ron', 'ned', 'ave', 'cou', 'gin', 'arr', 'sen', 'pec', 'ond', 'nic', 'lea', 'dia', 'sho', 'tai', 'ose', 'ula',
  'led', 'nsi', 'ral', 'omm', 'hin', 'ace', 'ete', 'can', 'nit', 'cia', 'tit', 'hea', 'ien', 'que', 'lli', 'wor',
  'rel', 'med', 'rai', 'tar', 'tie', 'nds', 'cke', 'fin', 'fic', 'acc', 'eti', 'ann', 'ath', 'rem', 'mis', 'rap',
  'ime', 'sit', 'cen', 'ade', 'ntr', 'vin', 'ara', 'use', 'eal', 'rou', 'ret', 'ual', 'fer', 'let', 'nda', 'win',
  'eco', 'iss', 'bil', 'imp', 'ref', 'omi', 'ora', 'hes', 'oli', 'ana', 'nse', 'tim', 'ase', 'ult', 'ize', 'bra',
  'nne', 'erv', 'ook', 'ope', 'lec', 'dic', 'uti', 'pti', 'dit', 'qui', 'hol', 'lla', 'ote', 'ges', 'spo', 'rre',
  'cla', 'val', 'hor', 'ker', 'rad', 'ifi', 'len', 'nis', 'ely', 'rri', 'las', 'esi', 'sha', 'rge', 'err', 'rch',
  'alt', 'tel', 'ign', 'low', 'vis', 'tab', 'iat', 'rma', 'ach', 'gre', 'cur', 'cri', 'isi', 'reg', 'nci', 'isc',
  'ros', 'lie', 'tia', 'ppe', 'arc', 'uct', 'mes', 'uni', 'met', 'sco', 'ese', 'sub', 'tru', 'rte', 'duc', 'vel',
  'cto', 'pli', 'lia', 'pat', 'emi', 'erm', 'eci', 'nor', 'sts', 'ict', 'rop', 'equ', 'sor', 'oni', 'rib', 'tho',
  'pin', 'llo', 'ett', 'oti', 'unc', 'ane', 'cas', 'ute', 'rse', 'lor', 'mic', 'ole', 'bri', 'nve', 'cin', 'inf',
  'hel', 'pol', 'lon', 'owe', 'rol', 'emo', 'ivi', 'mit', 'ics', 'ets', 'cul', 'ood', 'boo', 'ram', 'eta', 'net',
  'ami', 'mal', 'qua', 'sid', 'abi', 'emp',
  // ---- content-expand batch 4 (Andy oct13 "more letter combos for word bomb"; `node comboExpand.js`, each in >= 40
  // of botWords.txt — the same floor as batches 1–3) ----
  'qu', 'og', 'pp', 'ov', 'fa', 'gh', 'lu', 'ef', 'eg', 'rn', 'ib', 'ua', 'if', 'ue', 'pt', 'lt', 'ui', 'ki', 'du', 'rc', 'uc', 'av',
  'cte', 'hed', 'tly', 'rev', 'cer', 'dec', 'inv', 'sis', 'ced', 'ffe', 'lig', 'sol', 'aut', 'mot', 'row', 'ura', 'wer', 'ars',
  'bli', 'cho', 'ied', 'osi', 'sig', 'ery', 'ier', 'loc', 'los', 'orr', 'sel', 'spi', 'sup', 'adi', 'ged', 'hip', 'its', 'itu',
  'ked', 'mme', 'rio', 'rip', 'rve', 'urs', 'yin',
  // ---- content-expand batch 5 (Andy oct14 "maybe even more combos"): the 2-letter ones clear the usual >= 40-word floor
  // of botWords.txt; batch 4 used up every 3-letter combo above 40, so these 3-letter ones sit in 30-39 common words
  // (e.g. rom: from/room/romance, ugh: through/laugh, hoo: school/choose) — still solvable every turn, and the pool-size
  // weighting files them as late-game ----
  'mm', 'ff', 'rg', 'nn', 'pu', 'fl', 'ks', 'gu', 'ps', 'iz', 'oa', 'mu', 'fu', 'fr', 'ob', 'wo', 'dr', 'ld', 'rk', 'vo',
  'cc', 'ud', 'ei', 'oi', 'nu', 'ze', 'xp', 'sl', 'sm', 'hu', 'af', 'sy', 'cy', 'aw', 'gl', 'ye', 'ny', 'sk', 'dd', 'ju',
  'oy', 'sw', 'ft', 'jo', 'gg', 'xi',
  'rom', 'ext', 'pan', 'lac', 'tec', 'sal', 'del', 'bit', 'pea', 'sca', 'not', 'dat', 'ork', 'sec', 'urn', 'lay', 'rag',
  'fac', 'bin', 'bre', 'cra', 'bac', 'hou', 'cit', 'ugh', 'riv', 'fil', 'adv', 'rot', 'mor', 'but', 'mil', 'tom', 'bro',
  'pac', 'clo', 'cro', 'gan', 'dem', 'rig', 'hon', 'mod', 'spa', 'sea', 'mai', 'tem', 'leg', 'ket', 'oke', 'eng', 'def',
  'roo', 'bel', 'ape', 'nom', 'org', 'pet', 'coo', 'fra', 'dra', 'rod', 'gro', 'pho', 'roc', 'tee', 'lim', 'bal', 'cap',
  'bor', 'thi', 'off', 'mag', 'bar', 'rus', 'eak', 'fre', 'cli', 'hoo', 'uth', 'til', 'pas', 'vol',
  // ---- content-expand batch 6 (Andy nov6 "more combos"): every one sits in >= 30 of botWords.txt (batch 5's floor) AND in
  // >= 10 of the 5,000 most common words, which screens out web jargon (tl: little/title, wh: what/when, ok: book/look,
  // ean: mean/clean/ocean). The pool-size weighting files the thinner ones as late-game, as before ----
  'tl', 'ht', 'gs', 'ak', 'nf', 'go', 'ms', 'nv', 'rv', 'ok', 'ys', 'gn', 'bs', 'eb', 'ey', 'of', 'rl', 'hr', 'eo',
  'tc', 'rp', 'wh', 'cs', 'dl', 'eq', 'wn', 'hy', 'dy', 'je', 'ws', 'dg', 'xt', 'yi', 'rf', 'xe', 'dv', 'nl', 'xc',
  'lv', 'ik', 'oe', 'ja', 'ix',
  'usi', 'ema', 'ved', 'ode', 'ues', 'cks', 'evi', 'rov', 'arg', 'pon', 'eni', 'asi', 'nch', 'ffi', 'rce', 'ory',
  'mpo', 'ean', 'uit', 'ept', 'cts', 'rne', 'ima', 'exc', 'lls', 'ena', 'oth', 'oca', 'ela', 'egi', 'ega', 'ume',
  'rts', 'atu', 'oss', 'rds', 'efe', 'rde', 'ece', 'ays', 'rth', 'cus', 'rro',
  // ---- content-expand batch 7 (Andy dec9 "we need a lot more combos for word bomb"). The pool was 649 three-letter
  // combos and only FIVE longer ones, so turns looked alike: this adds 4-letter CHUNKS players recognise (ough, ness,
  // stru, fire) plus the rest of the 2s and 3s. Floors in botWords.txt (whole list / its 5,000 most common words):
  // 2-letter >= 15 / 6, 3-letter >= 20 / 8, 4-letter >= 15 / 5 - or, for chunks that are words themselves, 40+ entries
  // of the everyday dictionary ----
  'gy', 'ax', 'ka', 'ym', 'eu', 'za', 'ox', 'my', 'lf', 'yo', 'lp', 'tw', 'eh', 'yc', 'az', 'lk', 'ek', 'fy', 'iq',
  'aci', 'add', 'aff', 'aph', 'arl', 'arn', 'atc', 'ats', 'avi', 'ban', 'bas', 'bat', 'bea', 'blo', 'cam', 'cce',
  'cco', 'cel', 'cep', 'cie', 'cip', 'clu', 'cov', 'ctu', 'dan', 'dar', 'dea', 'dep', 'det', 'dev', 'die', 'dif',
  'dir', 'div', 'dow', 'eac', 'eam', 'ech', 'edu', 'eer', 'efi', 'elo', 'els', 'epa', 'epr', 'erc', 'erf', 'esc',
  'esp', 'eth', 'fec', 'fie', 'fir', 'flo', 'fol', 'fun', 'gar', 'gat', 'get', 'gge', 'hap', 'has', 'hat', 'hem',
  'hen', 'hic', 'hil', 'hop', 'hos', 'hot', 'ibe', 'ibi', 'ibl', 'ike', 'imi', 'inn', 'ior', 'iou', 'iso', 'ith',
  'ito', 'itt', 'jec', 'lab', 'lai', 'lde', 'lem', 'loa', 'loo', 'lve', 'mbe', 'mea', 'mem', 'mmi', 'mou', 'mpa',
  'ncy', 'new', 'oce', 'odu', 'ogr', 'olu', 'oma', 'omo', 'onc', 'onf', 'onv', 'opp', 'opt', 'orc', 'oto', 'ott',
  'oug', 'ovi', 'ows', 'pai', 'pic', 'plo', 'ppl', 'ppo', 'pur', 'put', 'ras', 'rga', 'rid', 'rim', 'rke', 'rks',
  'rme', 'rmi', 'rni', 'roa', 'rob', 'rog', 'rry', 'ruc', 'rvi', 'sat', 'sch', 'set', 'sic', 'som', 'sou', 'ssa',
  'sso', 'stu', 'sul', 'sum', 'tac', 'tag', 'tea', 'tis', 'too', 'try', 'tti', 'tua', 'tud', 'tut', 'uar', 'uat',
  'ubl', 'ubs', 'udi', 'ule', 'ull', 'upp', 'uri', 'urr', 'uto', 'vic', 'vid', 'vie', 'vio', 'wal', 'way', 'whe',
  'xpe', 'yer', 'zed',
  'ring', 'comp', 'ding', 'tive', 'ance', 'inte', 'ling', 'ical', 'ally', 'ence', 'cons', 'ster', 'over', 'ture',
  'sing', 'rate', 'king', 'cont', 'comm', 'pres', 'spec', 'ther', 'port', 'ator', 'tran', 'form', 'ress', 'vers',
  'lect', 'ties', 'tors', 'stra', 'late', 'dent', 'tain', 'disc', 'line', 'stri', 'part', 'serv', 'ount', 'stic',
  'ness', 'stan', 'ying', 'reat', 'cent', 'coun', 'rest', 'pect', 'side', 'ving', 'ever', 'trac', 'sure', 'rect',
  'scri', 'land', 'conf', 'grap', 'here', 'cess', 'ient', 'char', 'work', 'stor', 'sign', 'ship', 'pers', 'coll',
  'stru', 'arch', 'tern', 'rent', 'ange', 'vent', 'prov', 'cond', 'miss', 'stat', 'call', 'arti', 'mini', 'anti',
  'ches', 'conc', 'ious', 'prop', 'tent', 'rain', 'mark', 'wing', 'elec', 'crea', 'tric', 'sent', 'conv', 'duct',
  'book', 'ping', 'prin', 'ligh', 'ible', 'dist', 'less', 'expe', 'mate', 'posi', 'ward', 'aint', 'ized', 'ough',
  'plan', 'hand', 'sist', 'time', 'list', 'gene', 'ject', 'ower', 'medi', 'visi', 'vert', 'para', 'read', 'ages',
  'tory', 'stre', 'tant', 'chin', 'pend', 'rant', 'mber', 'lace', 'roun', 'test', 'ular', 'orga', 'pose', 'expl',
  'ease', 'ware', 'oper', 'oint', 'play', 'atch', 'tect', 'ense', 'vest', 'plac', 'edit', 'head', 'radi', 'cove',
  'lish', 'tage', 'brea', 'tend', 'loca', 'hous', 'clos', 'athe', 'rage', 'ball', 'back', 'some', 'heat', 'thin',
  'grou', 'thro', 'gree', 'urse', 'erse', 'aste', 'ater', 'atte', 'ette', 'icke', 'stro', 'illa', 'shin', 'phon',
  'wood', 'mist', 'wate', 'fish', 'ttle', 'clas', 'scre', 'unch', 'acke', 'ocke', 'star', 'fire', 'ream', 'foot',
  'wall', 'lion', 'long', 'cree', 'otte', 'flow', 'trip', 'shar',
];

// ---- Escalating combo difficulty ----
// Difficulty is proxied by combo LENGTH: a 2-letter combo matches far more words
// than a 3- or 4-letter one. Selection is weighted by length, and the weighting
// RAMPS with completedTurnCount - the same progress signal the timer uses (see
// computeTimerForTurn). Early game leans toward short/easy combos; as turns pile
// up it leans toward longer/harder ones. The per-combo weight is
// exp(pressure * (length - PIVOT)), which is always > 0, so every combo keeps a
// non-zero chance at every stage - a hard combo early or an easy one late is
// RARE, never impossible (a smooth ramp, not a hard cutoff).
//
// `pressure(turns) = min(BASE + turns * PER_TURN, MAX)` is a straight ramp
// clamped at the top, mirroring how computeTimerForTurn's linear decay is clamped
// at a floor. With the constants below:
//   turn 0   -> -1.50  short combos weighted ~e^1.5 per length step BELOW the pivot
//   turn 24  ->  0.00  neutral - length stops biasing selection
//   turn 27+ -> +0.20  long combos slightly favoured (dec9, batch 7: the pool itself now leans long, so a
//                      stronger push made late rounds much harder than before; medians match the old curve)
// So the first few turns are clearly-but-not-brutally easy (a length-4 combo is
// ~e^2 ~7x rarer than a length-2 one), it's roughly even around the mid-game, and
// late game leans hard. Tune the four constants to taste.
const COMBO_DIFFICULTY_PIVOT_LEN = 3; // length kept weight-neutral (exp(0) = 1)
const COMBO_PRESSURE_BASE = -1.5; // pressure at turn 0 (favours short)
const COMBO_PRESSURE_PER_TURN = 0.0625; // +1.0 over 16 turns -> neutral at ~turn 24
const COMBO_PRESSURE_MAX = 0.2; // clamp (reached ~turn 27; favours long)

/**
 * The length-weighting "pressure" for a given number of completed turns. Pure and
 * exported so it can be unit-tested the same way as computeTimerForTurn. Negative
 * favours shorter combos, positive favours longer; it ramps up with progress and
 * clamps at COMBO_PRESSURE_MAX.
 */
function comboDifficultyPressure(completedTurnCount) {
  const turns = Math.max(0, completedTurnCount || 0);
  return Math.min(
    COMBO_PRESSURE_BASE + turns * COMBO_PRESSURE_PER_TURN,
    COMBO_PRESSURE_MAX
  );
}

// ---- Pool-size-aware combo difficulty ----
// Length alone is a coarse difficulty proxy: a length-3 combo with a tiny word
// pool (e.g. 'nti') is far harder to answer than a length-3 with a deep pool
// (e.g. 'tio'), yet length-only weighting treats them identically. So we fold
// each combo's POOL SIZE into an "effective length": rarer pool -> higher
// effective length -> weighted like a longer (harder) combo. Pool size is the
// number of words in botWords.txt (the ~18k common-word corpus comboExpand.js
// already used to vet the combo list) that CONTAIN the combo - the same "word
// contains the combo" test players must satisfy. Computed ONCE, lazily, cached.
// If the corpus can't be read we fall back to plain length (no behaviour change).
const COMBO_RARITY_SCALE = 1.0; // ln(baseline/pool) -> bonus, before clamping
const COMBO_RARITY_BONUS_MAX = 1.2; // a tiny pool adds at most ~1 effective length
// Baseline percentile: pools at/above this are "common" (bonus 0); smaller pools
// earn a growing bonus. Set high (not the median) because many curated combos are
// deliberately small-pool, which drags the median down to where a genuinely hard
// combo like 'nti' already sits - so the median can't separate it from easy ones.
const COMBO_RARITY_BASELINE_PCT = 0.75;

// null = not yet computed; 'unavailable' = corpus unreadable (length-only fallback);
// otherwise a Map<combo, effectiveLength>.
let _effLenCache = null;

function _computeEffLenCache() {
  try {
    const words = fs
      .readFileSync(path.join(__dirname, 'botWords.txt'), 'utf8')
      .split(/\r?\n/);
    const poolByCombo = new Map(COMBOS.map((c) => [c, 0]));
    for (let w of words) {
      w = w.trim().toLowerCase();
      if (!w) continue;
      for (const c of COMBOS) {
        if (w.includes(c)) poolByCombo.set(c, poolByCombo.get(c) + 1);
      }
    }
    const sizes = COMBOS.map((c) => poolByCombo.get(c)).sort((a, b) => a - b);
    const baseline =
      sizes[Math.min(sizes.length - 1, Math.floor(COMBO_RARITY_BASELINE_PCT * sizes.length))] || 1;
    const cache = new Map();
    for (const c of COMBOS) {
      const pool = Math.max(1, poolByCombo.get(c));
      // log-scaled, never negative (common combos keep plain length), clamped.
      const bonus = Math.max(
        0,
        Math.min(COMBO_RARITY_BONUS_MAX, COMBO_RARITY_SCALE * Math.log(baseline / pool))
      );
      // a 4-letter chunk counts as a 3: its pool size already says how hard it is (batch 7)
      cache.set(c, Math.min(c.length, 3) + bonus);
    }
    return cache;
  } catch (err) {
    console.warn(
      `Combo pool-size weighting unavailable (${err.message}); using length-only weighting.`
    );
    return 'unavailable';
  }
}

// The rarity-adjusted effective length for a combo (>= its real length). Falls
// back to the plain length if the corpus was unreadable or the combo is unknown.
function comboEffectiveLength(combo) {
  if (_effLenCache === null) _effLenCache = _computeEffLenCache();
  if (_effLenCache === 'unavailable') return combo.length;
  const v = _effLenCache.get(combo);
  return v === undefined ? combo.length : v;
}

/**
 * Picks a combo from the list, weighted by LENGTH and scaled by game progress
 * (completedTurnCount): early game leans short/easy, later it leans long/hard,
 * but every combo always keeps a non-zero weight so any of them can still come up
 * at any stage. If `excludeCombo` is given, the result is guaranteed to differ
 * from it, so the prompt visibly changes from one turn to the next rather than
 * (rarely) repeating. `completedTurnCount` defaults to 0 (easiest weighting) so
 * the game-start call needs no progress argument. `usedCombos` (a Set, optional) is
 * every combo this game has shown; none of them is picked again. `recentCombos` (a Set, optional) is what the ROOM's
 * previous game showed (nov4, Andy "they need more combo variations"): skipped too, while anything else is left.
 */
function pickRandomCombo(excludeCombo, completedTurnCount = 0, usedCombos = null, recentCombos = null) {
  let pool = excludeCombo ? COMBOS.filter((c) => c !== excludeCombo) : COMBOS;
  // NO REPEATS IN A GAME (Andy oct14): skip every combo this game has already shown.
  // Only once all ~1,300 are used (never in practice) does it fall back to "not the last one".
  if (usedCombos && usedCombos.size) {
    const fresh = pool.filter((c) => !usedCombos.has(c));
    if (fresh.length) pool = fresh;
  }
  // …and, across games in the same room, the combos the LAST game showed (applyRecentCombos)
  if (recentCombos && recentCombos.size) {
    const fresher = pool.filter((c) => !recentCombos.has(c));
    if (fresher.length) pool = fresher;
  }
  const pressure = comboDifficultyPressure(completedTurnCount);

  // Weight each combo by exp(pressure * (effectiveLength - pivot)) - always
  // positive. effectiveLength = real length + a pool-size rarity bonus, so a
  // small-pool combo is weighted like a longer/harder one (see above).
  let total = 0;
  const weights = pool.map((c) => {
    const w = Math.exp(pressure * (comboEffectiveLength(c) - COMBO_DIFFICULTY_PIVOT_LEN));
    total += w;
    return w;
  });

  let r = Math.random() * total;
  for (let i = 0; i < pool.length; i += 1) {
    r -= weights[i];
    if (r < 0) return pool[i];
  }
  return pool[pool.length - 1]; // float-rounding safety net (r ~= total)
}

/**
 * Creates a fresh game object for a room. Players is an array of
 * { id, name } - the room manager is responsible for knowing which
 * players are connected; this function just sets up turn order and state.
 */
function createGame(players, difficultyKey) {
  const difficulty = DIFFICULTY_PRESETS[difficultyKey] || DIFFICULTY_PRESETS.medium;
  const startingLives = difficulty.lives || STARTING_LIVES;

  const game = {
    status: 'in_progress', // 'in_progress' | 'finished'
    difficultyKey: DIFFICULTY_PRESETS[difficultyKey] ? difficultyKey : 'medium',
    difficulty,
    // The number of hearts everyone starts with, echoed to clients so the heart
    // render always matches the actual elimination threshold for this tier.
    maxLives: startingLives,
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      lives: startingLives,
      eliminated: false,
    })),
    turnOrder: players.map((p) => p.id),
    currentPlayerIndex: 0,
    currentCombo: null, // set just below, once usedCombos exists
    usedCombos: new Set(), // every combo shown this game — never shown twice
    comboFailStreak: 0,
    usedWords: new Set(), // every word accepted so far, so none can be reused
    completedTurnCount: 0,
    currentTimerSeconds: difficulty.startSeconds,
    // Separate tallies so the post-game summary can distinguish a voluntary skip
    // (player chose to burn a life) from a genuine timeout (ran out the clock).
    timeoutCount: 0,
    skipCount: 0,
    winnerId: null,
  };
  // The opening combo: no turns completed yet → the easiest (shortest-favouring) weighting.
  game.currentCombo = nextCombo(game, 0);
  return game;
}

/** The next combo for this game — never the current one, never one already shown — recorded as used. */
function nextCombo(game, completedTurnCount) {
  if (!game.usedCombos) game.usedCombos = new Set(game.currentCombo ? [game.currentCombo] : []);
  const combo = pickRandomCombo(game.currentCombo, completedTurnCount, game.usedCombos, game.recentCombos || null);
  game.usedCombos.add(combo);
  return combo;
}

/** The newest combos a room remembers from its last game (a long game shows ~100; the pool is ~1,300). */
const RECENT_COMBOS_CAP = 450; // dec6: the room memory rolls several games (roomMemory.js)

/**
 * CROSS-GAME MEMORY (nov4): give a fresh game the combos the room's previous game showed, so a rematch doesn't reopen on
 * the same prompts. Re-picks the opening combo if it was one of them. Call right after createGame, before the
 * game_started broadcast. Pure (no I/O); a no-op for an empty / missing list.
 */
function applyRecentCombos(game, recent) {
  if (!game || !recent) return game;
  const list = [...recent].slice(-RECENT_COMBOS_CAP);
  if (!list.length) return game;
  game.recentCombos = new Set(list);
  if (game.recentCombos.has(game.currentCombo)) {
    game.usedCombos.delete(game.currentCombo);
    game.currentCombo = null;
    game.currentCombo = nextCombo(game, 0);
  }
  return game;
}

function getCurrentPlayerId(game) {
  return game.turnOrder[game.currentPlayerIndex];
}

function getActivePlayers(game) {
  return game.players.filter((p) => !p.eliminated);
}

/**
 * Computes what the timer should be for the NEXT turn, based on how many
 * turns have completed so far. This is recalculated each turn rather than
 * decremented in place, so it's always consistent even if turns get
 * skipped (e.g. a player disconnects).
 */
function computeTimerForTurn(game) {
  const { startSeconds, decreaseEveryNTurns, floorSeconds } = game.difficulty;
  const decreaseSteps = Math.floor(game.completedTurnCount / decreaseEveryNTurns);
  const seconds = startSeconds - decreaseSteps;
  return Math.max(seconds, floorSeconds);
}

/**
 * Advances turn order to the next non-eliminated player. If only one
 * player remains, the game ends and that player wins.
 */
/**
 * JOIN MID-GAME (STEP 54): players who joined by code while this game was running wait in
 * game.pendingPlayers as SPECTATORS and are dealt in here, at the start of the next turn advance:
 * appended to the END of the turn order with the tier's full starting lives. Additive — a game
 * with no pending joiners runs exactly as before.
 */
function dealInPending(game) {
  if (!Array.isArray(game.pendingPlayers) || game.pendingPlayers.length === 0) return [];
  const dealt = [];
  for (const p of game.pendingPlayers) {
    if (game.players.some((x) => x.id === p.id)) continue;
    game.players.push({ id: p.id, name: p.name, lives: game.maxLives, eliminated: false });
    game.turnOrder.push(p.id);
    dealt.push(p.id);
  }
  game.pendingPlayers = [];
  return dealt;
}

function advanceTurn(game) {
  dealInPending(game);
  const active = getActivePlayers(game);

  if (active.length <= 1) {
    game.status = 'finished';
    game.winnerId = active.length === 1 ? active[0].id : null;
    return;
  }

  let nextIndex = (game.currentPlayerIndex + 1) % game.turnOrder.length;
  let safetyCounter = 0;

  // Skip eliminated players. The safety counter prevents an infinite loop
  // in the pathological case where turnOrder and players get out of sync.
  while (
    game.players.find((p) => p.id === game.turnOrder[nextIndex])?.eliminated &&
    safetyCounter < game.turnOrder.length
  ) {
    nextIndex = (nextIndex + 1) % game.turnOrder.length;
    safetyCounter += 1;
  }

  game.currentPlayerIndex = nextIndex;
  game.currentTimerSeconds = computeTimerForTurn(game);
}

/**
 * Called when the current player's turn ends without a valid submission - either
 * the timer expired (`reason: 'timeout'`, the default) or the player voluntarily
 * skipped (`reason: 'skip'`). Both cost a life and advance the turn; the reason
 * only decides which tally we bump so the summary can report them separately.
 */
function handleTimeout(game, reason = 'timeout') {
  const currentPlayerId = getCurrentPlayerId(game);
  const player = game.players.find((p) => p.id === currentPlayerId);

  if (player) {
    player.lives -= 1;
    if (player.lives <= 0) {
      player.eliminated = true;
    }
  }

  // Attribute the life loss so timeouts and skips stay distinct in the summary.
  if (reason === 'skip') {
    game.skipCount = (game.skipCount || 0) + 1;
  } else {
    game.timeoutCount = (game.timeoutCount || 0) + 1;
  }

  // This player couldn't answer the current combo (timeout OR skip both land here).
  game.comboFailStreak = (game.comboFailStreak || 0) + 1;
  game.completedTurnCount += 1;
  advanceTurn(game);

  // Dead-combo rescue: once everyone still standing has whiffed this combo (a full
  // round, zero answers), retire it for a fresh, EASIER one so an unanswerable combo
  // can't loop forever / grind the lobby down.
  let comboSwapped = false;
  if (game.status === 'in_progress' && game.comboFailStreak >= getActivePlayers(game).length) {
    game.currentCombo = nextCombo(game, 0); // turn-0 weighting = easier
    game.comboFailStreak = 0;
    comboSwapped = true;
  }

  return {
    // The player who just lost the life (whether they timed out or skipped) - lets
    // the caller name them in the live feed even when they aren't eliminated.
    playerId: currentPlayerId,
    playerName: player ? player.name : null,
    eliminatedPlayerId: player && player.eliminated ? player.id : null,
    comboSwapped,
    combo: game.currentCombo,
  };
}

/**
 * Validates and applies a word submission for the current player.
 * Returns a result object describing what happened - the caller
 * (room manager) is responsible for broadcasting it and managing timers.
 *
 * This function does NOT check whether it's actually this player's turn -
 * that's the caller's job, since it requires knowing the connection's
 * player id, which lives in the networking layer.
 */
async function submitWord(game, rawWord, opts = {}) {
  const word = rawWord.trim().toLowerCase();
  const combo = game.currentCombo;

  // SUBMIT-TIME TURN CONTEXT (protocol): the client may tag a submission with the
  // fragment it was TYPING AGAINST (opts.expectedCombo). If that no longer matches
  // the live combo, the turn has already rotated - the word was for a past fragment.
  // Reject it cleanly as `turn_over` INSTEAD of running the containment check against
  // the NEW fragment, which produced the misleading "MUST CONTAIN <new fragment>" on
  // a word the player validly typed for the old one. Legacy clients that send no
  // expectedCombo keep the previous behavior unchanged.
  if (opts.expectedCombo != null && opts.expectedCombo !== combo) {
    return { accepted: false, reason: 'turn_over' };
  }

  if (word.length < 3) {
    return { accepted: false, reason: 'too_short' };
  }

  // Reject oversized garbage BEFORE the dictionary call: a huge string would
  // make that call fail and fail OPEN, accepting the blob into usedWords.
  if (word.length > MAX_WORD_LENGTH) {
    return { accepted: false, reason: 'too_long' };
  }

  // The core Word Bomb rule: the word must contain the combo anywhere.
  // Both are already lowercased, so this is a case-insensitive match.
  if (!word.includes(combo)) {
    return { accepted: false, reason: 'missing_combo', combo };
  }

  if (game.usedWords.has(word)) {
    return { accepted: false, reason: 'already_used' };
  }

  // Snapshot the turn position BEFORE the (possibly slow, uncached) dictionary
  // lookup we're about to await. completedTurnCount advances on EVERY completed
  // turn - a successful submit OR a timeout - so it's a monotonic "which turn are
  // we on" marker. Captured here so the race guard below can tell whether the
  // turn moved on while we were awaiting.
  const turnAtSubmit = game.completedTurnCount;

  const valid = await isValidWord(word);
  if (!valid) {
    return { accepted: false, reason: 'not_a_word' };
  }

  // RACE GUARD (fix/turn-race): the dictionary lookup above is awaited, and in
  // the last second of a turn the turn timer's handleTimeout can fire DURING that
  // await - it costs this player a life and advances the turn. If we then applied
  // this word we'd double-advance the turn, wrongly skip the next player, and clear
  // their freshly-started timer (TOCTOU). So if the turn advanced, or the game
  // ended, while we were awaiting, DISCARD this submission WITHOUT mutating any
  // state. The caller treats a non-accepted result as an ordinary reject (it does
  // not touch turns, lives, or timers), so the discard is clean. This guard lives
  // here, not in the caller, because the turn-advancing mutation below happens
  // inside this function after the await - the caller can't intercept between them.
  if (game.status !== 'in_progress' || game.completedTurnCount !== turnAtSubmit) {
    return { accepted: false, reason: 'turn_over' };
  }

  // All checks passed - record the word and roll a fresh combo for the next
  // player (guaranteed different from the one just solved). completedTurnCount was
  // just bumped, so the new combo's difficulty reflects progress so far.
  game.usedWords.add(word);
  game.completedTurnCount += 1;
  game.currentCombo = nextCombo(game, game.completedTurnCount);
  game.comboFailStreak = 0;
  advanceTurn(game);

  return { accepted: true, word, combo: game.currentCombo };
}

module.exports = {
  dealInPending,
  DIFFICULTY_PRESETS,
  MIN_PLAYERS_TO_START,
  COMBOS,
  createGame,
  getCurrentPlayerId,
  getActivePlayers,
  computeTimerForTurn,
  advanceTurn,
  handleTimeout,
  submitWord,
  pickRandomCombo,
  nextCombo,
  applyRecentCombos,
  RECENT_COMBOS_CAP,
  comboDifficultyPressure,
  _setDictionaryForTesting,
};
