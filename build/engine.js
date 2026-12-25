/* ============ Brewing Station ENGINE (build/engine.js) ============
   Contract 2 of the build spec. Pure analysis of the OPEN deck (global S) with its
   pool loaded. It never saves and never changes the deck. (The one touch on S: the
   test games add 'cmdr' to S.wins for a moment when the commander is a threat, and
   take it out again in the same call.) It loads after the page's inline script, so
   the page's globals (S, poolCard, score, rolesOf, isGC, ...) are in scope.

   Everything that judges shows its working: every score lists the cards it counted.
   Everything that reads cards reads the rules text (the card's own name, and "this
   creature" style self references, become ~), never a list of card names, so it works
   on any deck. The commander counts three times wherever the deck's plan is read.

   Sync calls are cached per deck (the cache key changes whenever a card, a job,
   the bracket or the pool changes). Network calls return Promises and cache through
   cacheGet/cachePut (always awaited, so an async cache works too).
   Nothing here throws for missing data: lists come back empty with a `note`. */
(function(){
'use strict';

var E = {};
var DAY_MS = 864e5;

/* ---------- small helpers ---------- */
function lc(s){ return String(s == null ? '' : s).toLowerCase(); }
function front(n){ return lc(n).split(' // ')[0]; }
function r1(x){ return Math.round(x * 10) / 10; }
function r2(x){ return Math.round(x * 100) / 100; }
function clamp(x, a, b){ return Math.max(a, Math.min(b, x)); }
function pc(x){ return Math.round((x || 0) * 100) + '%'; }
function words(n, one, many){ return n + ' ' + (n === 1 ? one : (many || one + 's')); }
function uniq(a){ var s = {}, o = []; a.forEach(function(x){ if(!s[x]){ s[x] = 1; o.push(x); } }); return o; }
function withNote(v, note){ if(note) v.note = note; return v; }
function rxEsc(s){ return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function bk(){ var b = +S.bracket; return b >= 1 && b <= 5 ? b : 3; }
function short(){ return S.cmd ? S.cmd.n.split(',')[0].split(' // ')[0] : 'this commander'; }
function has(){ return typeof S !== 'undefined' && S && S.cmd; }
function fixOf(n){ var f = S.roleFix || {}; if(f[n]) return f[n]; for(var k in f) if(sameName(n, k) || sameName(k, n)) return f[k]; return ''; }
function winsOk(){ return Array.isArray(S.wins); }
function safeScore(c){
  // A staple fetched from Scryfall has no EDHREC numbers for this commander: its staple rank stands in.
  if(c && !c.stats && c.staple) return c.staple.v;
  if(!c || !c.stats) return 0.05;
  try{ return winsOk() ? score(c) : bestInc(c); }catch(e){ return 0.05; }
}
function isGc(c){ try{ return !!c && isGC(c); }catch(e){ return !!(c && c.gc); } }
// Not out yet: Scryfall already lists preview cards as legal, so the release date decides.
function notOutYet(c){ return !!(c && c.rel) && c.rel > new Date().toISOString().slice(0, 10); }
function noUnreleased(c){ try{ return !unreleased(c) && !notOutYet(c); }catch(e){ return true; } }
function okAdd(c){
  if(!c || c.legal !== 'legal') return false;
  try{ if(!withinCI(c)) return false; }catch(e){ return false; }
  if(!noUnreleased(c)) return false;
  if(!c.roles) c = Object.assign({}, c, { roles:rolesFor(c) });
  try{ return allowed(c); }catch(e){ return true; }
}

/* ---------- fast name lookups (poolCard is a linear search) ---------- */
var PIX = { pool:null, len:-1, map:{} };
function pix(){
  var p = (S && S.pool) || [];
  if(PIX.pool === p && PIX.len === p.length) return PIX.map;
  var m = {};
  p.forEach(function(c){ var k = lc(c.n), f = front(c.n); if(!m[k]) m[k] = c; if(!m[f]) m[f] = c; });
  PIX = { pool:p, len:p.length, map:m };
  return m;
}
function pcard(n){ if(!n) return null; var m = pix(); return m[lc(n)] || m[front(n)] || (PEX && (PEX[lc(n)] || PEX[front(n)])) || null; }
var PEX = null;   // cards a what-if brings in that are not in the pool (staples), only while it runs
var WIF = { on:false, combos:[], sim:null };   // a what-if is running (ENGINE.score): see whatIf()
function cmdCards(){
  return [S.cmd, S.partner].filter(Boolean).map(function(c){ return pcard(c.n) || c; });
}
var ROLES = {};
function rolesFor(c){
  if(c.roles) return c.roles;
  var k = c.n + '|' + (c.o || '').length;
  return ROLES[k] || (ROLES[k] = (function(){ try{ return rolesOf(c); }catch(e){ return {}; } })());
}

/* ---------- rules text: lower case, no reminder text, self references become ~ ---------- */
var TXT = {};
var SELF_RX = /\bthis (?:creature|artifact|enchantment|equipment|land|permanent|vehicle|aura|planeswalker|card|spell|token|battle|saga|class|case|room|siege|kindred)\b/g;
function tx(c){
  var key = c.n + '|' + (c.o || '').length;
  if(TXT[key] != null) return TXT[key];
  var o = noUlt(lc(c.o).replace(/\([^)]*\)/g, ''));
  var names = [lc(c.n)].concat(lc(c.n).split(' // '));
  names.slice().forEach(function(n){ var s = n.split(', ')[0]; if(s !== n && s.length >= 4) names.push(s); });
  uniq(names).sort(function(a, b){ return b.length - a.length; }).forEach(function(n){ if(n) o = o.split(n).join('~'); });
  o = o.replace(SELF_RX, '~');
  return (TXT[key] = o);
}
// A planeswalker's ultimate (a loyalty cost of 6 or more) and emblems are not what the card does in a
// normal game, so they never count toward its jobs or plans (Garruk's -7 is not a tutor).
function noUlt(o){
  return o.replace(/(?:^|\n)[\u2212-](?:[6-9]|\d\d+): [^\n]*/g, '\n').replace(/you get an emblem with "[^"]*"\.?/g, '').replace(/^\n+/, '');
}
// Damage amplifiers (Torbran, Fiery Emancipation): every token, attacker and ping hits harder.
var DMG_AMP = /deals? that much damage plus \d|deals? (?:double|triple|twice|three times) that (?:much )?damage|if a (?:[a-z]+ )?source you control would deal damage|\bred sources you control\b/;
// The text with "create ... tokens" clauses taken out, so a card that only makes
// Goblin tokens is not read as a card that rewards Goblins.
function rest(o){ return o.replace(/\bcreates? [^.]*?\btokens?\b/g, ' '); }

/* ---------- themes, read off rules text ----------
   en(c, o, rest, R) -> weight when the card feeds the theme (enabler).
   pay(c, o, rest, R) -> true when the card rewards the theme (payoff).
   full = enablers for a full load in 99 cards; pf = payoffs for a full load.
   enN/payN are plural phrases for notes, enW/payW singular ones for links. */
// Keywords whose only mention of tokens is in the reminder text (stripped) are listed by name.
var TOKEN_MAKER = /\bcreates? [^.]*?(?:\bcreature tokens?\b|\d+\/\d+[^.]*?\btokens?\b|token that's a copy|tokens? that are copies)|\bpopulate\b|\bamass\b|\bincubate\b|\bfabricate \d|\bmyriad\b|\bmobilize\b|\bafterlife \d|\boffspring\b|\bsquad\b|for mirrodin!|\bembalm\b|\beternalize\b|\bencore\b/;
function rx(re){ return function(c, o){ return re.test(o); }; }
function rxW(re){ return function(c, o){ return re.test(o) ? 1 : 0; }; }
var TH = [
  { k:'tokens', label:'Tokens', full:10, pf:4,
    enN:'make creature tokens', payN:'reward a wide board', enW:'makes creature tokens', payW:'rewards a wide board',
    en:function(c, o){ return TOKEN_MAKER.test(o) ? 1 : 0; },
    // Tested on the text without its own "create ... tokens" clauses (r), except the
    // triggers on creating tokens, which name tokens by nature (tested on o).
    pay:function(c, o, r){ return /if (?:one or more )?tokens? would be created|whenever you create [^.]*?\btokens?\b|whenever you (?:create or )?sacrifice (?:a|one or more) tokens?/.test(o) ||
      /\btokens? you control\b|\bcreature tokens?\b|whenever (?:one or more |a |an |another )?(?:other )?(?:nontoken )?creatures? (?:you control )?enters?\b|creatures you control get \+|for each (?:other )?creature you control|number of creatures you control/.test(r) || DMG_AMP.test(o); } },
  // Treasure, Food, Clues and the like, with what doubles or rewards every kind of token (Doubling Season,
  // Parallel Lives since its wording changed, Elspeth, Storm Slayer, Kambal). Creature tokens are Tokens' job.
  { k:'anytokens', label:'Treasure and other tokens', full:6, pf:1,
    enN:'make Treasure, Food, Clues or other tokens', payN:'double or reward every kind of token', enW:'makes Treasure or other noncreature tokens', payW:'doubles or rewards every kind of token',
    en:function(c, o){
      var re = /\bcreates? ([^.]*?)\btokens?\b/g, m;
      while((m = re.exec(o))){
        if(/creature|\d+\/\d+|cop(?:y|ies)|that many|those|^or /.test(m[1])) continue;
        if(m[1].replace(/\b(?:a|an|one or more|tapped|untapped|x|two|three|four)\b/g, '').replace(/[\s,]+/g, '')) return 1;
      }
      return 0; },
    pay:function(c, o){
      if(/one or more tokens would be created|would create one or more tokens|twice that many (?:of those )?tokens|whenever you create (?:or sacrifice )?(?:a|one or more) tokens?\b|whenever (?:one or more|a|another) tokens? (?:you control )?enters?\b|whenever one or more tokens you control enter|for each token you control/.test(o)) return true;
      var re = /(\w+ )?tokens? you control (?:get|have|enter|are)\b/g, m;
      while((m = re.exec(o))) if(m[1] !== 'creature ') return true;
      return false; } },
  // Copying spells, and the instants and sorceries worth copying.
  { k:'copyspell', label:'Copying spells', full:3, pf:6,
    enN:'copy spells', payN:'are spells worth copying', enW:'copies spells', payW:'is a spell worth copying',
    en:rxW(/\bcopy (?:target|that|the next|it|each|those) (?:instant|sorcery|spell)|copy (?:target|that) (?:instant or sorcery|activated or triggered)|\bcasualty\b|\breplicate\b|\bstorm\b|copy it\. you may choose new targets/),
    pay:function(c, o){ return /\b(?:Instant|Sorcery)\b/.test(c.type || '') && (c.mv || 0) >= 2 && /\bdraw|\bdestroy|\bexile|\breturn|\bsearch|\bcreate|\btake an extra turn|\bdeals? \d|\bcounter target/.test(o); } },
  { k:'sacrifice', label:'Sacrifice and death', full:8, pf:3,
    enN:'give you bodies to sacrifice', payN:'turn deaths into value', enW:'gives it bodies to sacrifice', payW:'turns deaths into value',
    en:function(c, o){ return /\bwhen ~ dies\b/.test(o) || TOKEN_MAKER.test(o) ? 1 : 0; },
    pay:rx(/\bsacrifice (?:a|an|another|one or more|x|two|three|any number of) (?:other )?(?:[a-z-]+ )?[a-z]+\b[^.:"]*?:|additional cost[^.]*?sacrifice (?:a|an|another)|whenever [^.]*?\b(?:a|an|another|one or more)(?: other)?(?: nontoken)? [^.]*?\bdies\b|is put into (?:a|your) graveyard from the battlefield|creatures? (?:that )?died this turn|whenever you sacrifice|equipped creature dies|deals? that much damage plus \d|deals? (?:double|triple|twice|three times) that (?:much )?damage|if a (?:[a-z]+ )?source you control would deal damage/) },
  { k:'counters', label:'+1/+1 counters', full:10, pf:3,
    enN:'put +1/+1 counters out', payN:'reward counters', enW:'puts +1/+1 counters out', payW:'rewards +1/+1 counters',
    en:rxW(/\bputs? (?:a|an|one|two|three|four|x|that many|\w+) (?:additional )?\+1\/\+1 counters? on|enters(?: the battlefield)? with [^.]*?\+1\/\+1 counters?|\bdistribute [^.]*?\+1\/\+1|\bproliferate\b|\bbolster \d|\bsupport \d|\badapt \d|\boutlast\b|\bmentor\b|\btraining\b|\briot\b|\bevolve\b|\bmodular\b|\bgraft\b|\bmonstrosity\b|\bbackup \d/),
    pay:rx(/with (?:a|one or more) \+1\/\+1 counters? on (?:it|them)|for each \+1\/\+1 counter|if it had counters on it|whenever you put (?:a|one or more) [^.]*?counters? on|move (?:all|a|one or more|any number of) counters?|\+1\/\+1 counters? (?:would be )?(?:put|placed) on|whenever (?:one or more )?\+1\/\+1 counters? (?:are|is) put|number of \+1\/\+1 counters|twice that many [^.]*?counters|that many plus one|double the number of [^.]*?counters|creatures? you control with (?:counters|\+1\/\+1)|\bproliferate\b/) },
  { k:'graveyard', label:'Graveyard and recursion', full:8, pf:3,
    enN:'fill your graveyard', payN:'use your graveyard', enW:'fills your graveyard', payW:'uses your graveyard',
    en:rxW(/(?:^|[\n.:;,] ?)(?:then )?(?:you )?mills? (?:a|an|one|two|three|four|five|six|seven|x|\w+) cards?|\bsurveil \d|\bdredge\b|\bdiscards? (?:a|one|two|three|x|that many|your hand|their hand|\w+ cards?)|put (?:the top [^.]*?|that card|those cards) into your graveyard|each player discards|\bconniv/),
    pay:rx(/(?:return|put|cast|play) [^.]*?from (?:your|a|any) graveyards?|from your graveyard (?:to|onto)|cards? in your graveyard|creature card in a graveyard|return enchanted creature card|\bflashback\b|\bunearth\b|\bescape\b|\bembalm\b|\beternalize\b|\bdisturb\b|\bjump-start\b|\bretrace\b|\bdelve\b|\bthreshold\b|\bdelirium\b|\bencore\b|\bscavenge\b|\bundergrowth\b/) },
  { k:'spells', label:'Instants and sorceries', full:15, pf:3,
    enN:'are instants or sorceries', payN:'reward casting them', enW:'is an instant or sorcery', payW:'rewards casting instants and sorceries',
    en:function(c){ return /\b(?:Instant|Sorcery)\b/.test(c.type) ? 1 : 0; },
    pay:function(c, o){ var s = o.replace(/counter target [^.]*?spell/g, ''); return /whenever you cast (?:an?|your first|your second)? ?(?:instant|sorcery|noncreature)|instant (?:or|and) sorcery spells?|instant or sorcery cards?|noncreature spells?|\bprowess\b|\bmagecraft\b|copy target (?:instant|sorcery)|whenever you cast or copy|\bstorm\b/.test(s); } },
  { k:'artifacts', label:'Artifacts', full:15, pf:3,
    enN:'are or make artifacts', payN:'reward artifacts', enW:'is or makes an artifact', payW:'rewards artifacts',
    en:function(c, o){ return /\bArtifact\b/.test(c.type) || /\bcreates? [^.]*?\b(?:treasure|clue|food|blood|powerstone|map|gold|junk|incubator|thopter|servo|construct|artifact)\b[^.]*?\btokens?\b/.test(o) ? 1 : 0; },
    pay:rx(/\bartifacts? you control\b|whenever (?:an?|one or more|another) (?:nontoken )?artifacts? (?:you control )?(?:enters?|is put into)|for each artifact|number of artifacts|sacrifice (?:an?|another) artifact|\bimprovise\b|\baffinity for artifacts\b|\bmetalcraft\b|artifact spells?|whenever you cast an artifact|artifact creatures? you control/) },
  { k:'enchantments', label:'Enchantments', full:12, pf:3,
    enN:'are enchantments', payN:'reward enchantments', enW:'is an enchantment', payW:'rewards enchantments',
    en:function(c){ return /\bEnchantment\b/.test(c.type) ? 1 : 0; },
    pay:rx(/\benchantments? you control\b|whenever (?:an?|another|one or more) (?:nontoken )?enchantments? (?:you control )?enters?|whenever you cast an? (?:enchantment|aura)|for each enchantment|number of enchantments|\bconstellation\b|enchantment spells?/) },
  { k:'lifegain', label:'Life gain', full:8, pf:3,
    enN:'gain life', payN:'reward gaining life', enW:'gains life', payW:'rewards gaining life',
    en:rxW(/\blifelink\b|\byou gain (?:\d+|x|that much|an amount of|\w+) life|\bgains? (?:\d+|x) life|gain life equal/),
    pay:rx(/whenever you gain life|if you would gain life|life you(?:'ve)? gained|you gained life this turn|gained (?:\d+|x) or more life|amount of life you gained|whenever you gain \d+ or more life/) },
  { k:'landfall', label:'Landfall and extra lands', full:6, pf:3,
    enN:'put extra lands out', payN:'reward lands entering', enW:'puts extra lands out', payW:'rewards lands entering',
    en:rxW(/you may play (?:an? )?additional lands?|play an additional land|put (?:a|an|up to \w+|two|x|that many|those|it) [^.]*?lands? cards?[^.]*? onto the battlefield|search your library for [^.]*?lands? cards?[^.]*?(?:put|onto) [^.]*?battlefield|return [^.]*?lands? cards? from your graveyard to the battlefield|play lands from your graveyard|\bexplores?\b/),
    pay:rx(/\blandfall\b|whenever (?:a|an|one or more|another) (?:nontoken )?(?:lands?|mountains?|forests?|islands?|swamps?|plains) (?:you control )?enters?|whenever you play a land|for each land you control|number of lands you control/) },
  { k:'combat', label:'Attacking', full:8, pf:3,
    enN:'help your creatures attack', payN:'reward attacking', enW:'helps your creatures attack', payW:'rewards attacking',
    en:function(c, o){
      // Only cards that help the whole team (or any creature) attack; a creature's own haste does not count.
      return /creatures you control (?:get \+|(?:gain|have) [^.]*?\b(?:haste|trample|menace|flying|double strike|first strike)\b)|creatures (?:you control )?can't be blocked|untap all creatures you control|(?:target|equipped|enchanted) creature (?:gains?|has|gets \+\d+\/\+\d+ and (?:gains?|has)) [^.]*?\b(?:haste|trample|menace|flying|double strike)/.test(o) ? 1 : 0; },
    pay:function(c, o){ return /whenever [^.]*?\battacks?\b|whenever [^.]*?deals combat damage|attacking creatures?|creature attacking causes|combat damage to (?:a player|an opponent|one or more)|whenever you attack|additional combat|extra combat|\bbattle cry\b|\bmyriad\b|\bmelee\b|\bexalted\b|\bdethrone\b|\braid\b/.test(o) || DMG_AMP.test(o); } },
  { k:'etb', label:'Enter abilities and blink', full:8, pf:2,
    enN:'have an enter ability', payN:'repeat enter abilities', enW:'has an enter ability to repeat', payW:'repeats enter abilities',
    en:function(c, o){ return /\bCreature\b/.test(c.type) && /\bwhen ~ enters\b/.test(o) ? 1 : 0; },
    pay:rx(/exile (?:target|another target|up to (?:one|two|\w+) (?:other )?target|each|two target)[^.]*?(?:creatures?|permanents?|artifacts?)[^.]*?(?:,|\.)? (?:then )?return (?:it|them|that card|those cards)|return (?:it|that card|those cards|them) to the battlefield under (?:its|their) owner's control|\bblink\b|\bflicker\b|triggers an additional time|token that's a copy of (?:target|another)|tokens? that (?:are|is) (?:a )?cop(?:y|ies) of/) },
  { k:'drawpay', label:'Card draw payoffs', full:8, pf:2,
    enN:'draw extra cards', payN:'reward drawing', enW:'draws extra cards', payW:'rewards drawing cards',
    en:function(c, o, r, R){ return R.draw ? 1 : 0; },
    pay:rx(/whenever you draw (?:a|your second|one or more|your first)? ?cards?|for each card you(?:'ve)? drawn|cards? (?:you've )?drawn this turn|whenever (?:a player|an opponent|each opponent|one or more (?:players|opponents)) draws?|second card each turn/) },
  { k:'discard', label:'Discard', full:5, pf:2,
    enN:'discard cards', payN:'reward discarding', enW:'discards cards', payW:'rewards discarding',
    en:rxW(/\bdiscards? (?:a|one|two|three|x|that many|your hand|their hand|\w+ cards?)|\bdiscard your hand|each player discards|\bcycling\b|\bconniv|\bchannel\b|\bblood tokens?\b/),
    pay:rx(/whenever you discard|whenever (?:a player|an opponent|one or more (?:players|opponents)) discards?|\bmadness\b|whenever you cycle|cards? discarded this way/) },
  { k:'mill', label:'Mill', full:5, pf:2,
    enN:'mill opponents', payN:'reward full graveyards', enW:'mills opponents', payW:'rewards milling',
    en:rxW(/(?:target (?:player|opponent)|each (?:player|opponent)|that player|defending player|each other player) mills?\b/),
    pay:rx(/cards? in (?:an opponent's|each opponent's|target opponent's|target player's|opponents') graveyards?|for each card in (?:target|each|that) (?:player's|opponent's) graveyard|whenever (?:a card|one or more cards) (?:is|are) put into an opponent's graveyard|no cards in (?:their|his or her) library|opponents'? graveyards?/) },
  { k:'voltron', label:'Equipment and auras', full:6, pf:2,
    enN:'are Equipment or Auras', payN:'reward suiting up', enW:'is Equipment or an Aura', payW:'rewards Equipment and Auras',
    en:function(c, o){ return /\bEquipment\b/.test(c.type) || (/\bAura\b/.test(c.type) && /enchant creature|enchanted creature/.test(o)) ? 1 : 0; },
    pay:rx(/for each (?:equipment|aura)|(?:equipment|auras?) (?:you control|attached to)|whenever (?:an? |one or more )?(?:equipment|auras?) (?:you control )?(?:enters|becomes? attached)|equip abilities|equipped or enchanted|is equipped|becomes? equipped|enchanted by|\battach(?:es)? (?:target|an?|up to)|equipped creatures? you control|whenever ~ becomes the target of an aura/) },
  { k:'bigmana', label:'Big mana', full:12, pf:4,
    enN:'make extra mana', payN:'use big mana', enW:'makes extra mana', payW:'turns big mana into value',
    en:function(c, o, r, R){
      if(/add (?:one|an) additional|twice as much (?:mana|of)|twice that much mana|untap all lands|adds? (?:an )?additional (?:\{|mana)|add an amount of|add (?:\{[a-z0-9]\})+ for each|add x mana/.test(o)) return 1.5;
      if(/\b(?:Instant|Sorcery)\b/.test(c.type) && /\badd \{/.test(o)) return 1;
      return R.ramp ? 0.5 : 0; },
    pay:function(c, o){ return (!isLand(c) && (/\{X\}/.test(c.cost || '') || c.mv >= 7)) || /\{x\}[^.:\n]*:/.test(o) || /(?:^|\n)\{\d+\}(?:\{[a-z]\})*: (?!add)/.test(o); } },
  { k:'exile', label:'Cast from exile or the top', full:5, pf:2,
    enN:'let you cast from exile or the top', payN:'reward casting from exile', enW:'lets you cast from exile or the top', payW:'rewards casting from exile',
    en:rxW(/exile the top [^.]*?(?:you may (?:play|cast)|until)|you may (?:play|cast) [^.]*?(?:from the top of your library|from exile|exiled with)|look at the top card of your library (?:at )?any time|\bforetell\b|\bplot\b|\bsuspend\b|\bcascade\b|\bdiscover \d|\badventure\b/),
    pay:rx(/whenever you cast a spell from (?:exile|anywhere other than your hand)|cast from exile|spells? you cast from (?:exile|anywhere)|cards? you own in exile|from anywhere other than your hand/) },
  { k:'walkers', label:'Planeswalkers', full:5, pf:2,
    enN:'are planeswalkers', payN:'reward planeswalkers', enW:'is a planeswalker', payW:'rewards planeswalkers',
    en:function(c){ return /\bPlaneswalker\b/.test(c.type) ? 1 : 0; },
    // Loyalty, planeswalkers, proliferate, or counters of every kind ("one or more counters", as on
    // Doubling Season). A +1/+1 counter doubler does nothing for a planeswalker, and a planeswalker
    // putting loyalty on itself rewards nothing.
    pay:function(c, o){ var s = o.replace(/loyalty counters? on ~/g, ''); return /\bplaneswalkers? you control\b|loyalty abilit|loyalty counters?|whenever you activate a loyalty ability|planeswalker spells?|\bproliferate\b|twice that many (?:of (?:those|each of those kinds of) )?counters|one or more counters\b|counters? (?:would be )?put on (?:a|each) planeswalker/.test(s); } },
  { k:'edicts', label:'Opponents sacrifice and discard', full:5, pf:2,
    enN:'make opponents sacrifice or discard', payN:'reward it', enW:'makes opponents sacrifice or discard', payW:'rewards opponents sacrificing or discarding',
    en:rxW(/(?:each opponent|target (?:player|opponent)|each player|defending player|that player|each other player|controller) (?:sacrifices|discards)|(?:opponent|player) (?:sacrifices|discards) [^.]*?unless/),
    pay:rx(/whenever (?:an opponent|a player|one or more (?:opponents|players)) (?:sacrifices|discards)|whenever an opponent sacrifices [^.]*? or discards|(?:onto|to) the battlefield under your control from (?:their|a|an opponent's) graveyard/) },
  { k:'untap', label:'Tap abilities and untapping', full:3, pf:3,
    enN:'have tap abilities worth repeating', payN:'untap them or give haste', enW:'has a tap ability worth repeating', payW:'untaps it or gives it haste',
    en:function(c, o){ return /\bCreature\b/.test(c.type) && /(?:^|\n)[^:\n"]*\{t\}[^:\n"]*:/.test(o) && !/(?:^|\n)\{t\}: add /.test(o) ? 1 : 0; },
    pay:rx(/untap (?:another )?target (?:creature|permanent|legendary creature)|untap (?:equipped|enchanted) creature|untap all creatures|as though (?:it|they|those creatures) had haste|(?:equipped|enchanted|target) creature (?:gains?|has) [^.]*?\bhaste\b|\b[a-z]+s you control [^.]*?\b(?:have|gain) [^.]*?\bhaste\b|copy (?:that|target) (?:activated )?ability|has all activated abilities of (?:all )?creatures you control|whenever an ability of (?:equipped|enchanted) creature is activated|whenever you activate an ability/) }
];
var THK = {}; TH.forEach(function(t){ THK[t.k] = t; });

/* Tribal themes are built per deck: the commander's creature types, plus any type
   that 8 or more of the deck's creatures share. */
var PLURAL = { hero:'Heroes', mouse:'Mice', ox:'Oxen', fungus:'Fungi', djinn:'Djinn', sheep:'Sheep', fish:'Fish', homunculus:'Homunculi', cyclops:'Cyclopes', mongoose:'Mongooses', octopus:'Octopuses' };
function pluralT(t){
  var l = t.toLowerCase();
  if(PLURAL[l]) return PLURAL[l];
  if(/[^aeiou]y$/.test(l)) return t.slice(0, -1) + 'ies';
  if(/(?:elf|dwarf|wolf)$/.test(l)) return t.slice(0, -1) + 'ves';
  if(/(?:s|x|ch|sh)$/.test(l)) return t + 'es';
  return t + 's';
}
var TRX = {};
function tribeRx(t){ return TRX[t] || (TRX[t] = new RegExp('\\b(?:' + rxEsc(t.toLowerCase()) + '|' + rxEsc(pluralT(t).toLowerCase()) + ')\\b')); }
function creatureTypes(c){ return /\b(?:Creature|Kindred|Tribal)\b/.test(c.type || '') ? subtypes(c).filter(function(s){ return !/^(?:Equipment|Aura|Vehicle|Saga|Food|Treasure|Clue)$/.test(s); }) : []; }
function tribeTheme(t, main){
  var R = tribeRx(t), p = pluralT(t);
  return { k:'tribe:' + t, tribe:t, main:!!main, label:p, full:15, pf:4,
    enN:'are ' + p + ' or make them', payN:'reward ' + p, enW:'is or makes a ' + t, payW:'rewards ' + p,
    en:function(c, o){
      if(creatureTypes(c).indexOf(t) >= 0 || (c.kw || []).indexOf('Changeling') >= 0) return 1;
      var m = o.match(/\bcreates? [^.]*?\btokens?\b/g);
      return m && m.some(function(s){ return R.test(s); }) ? 1 : 0; },
    pay:function(c, o, r){ return R.test(r) || (main && /creature type|chosen type|shares? a creature type/.test(o)); } };
}

/* ---------- what one card does (deck independent, cached by name) ---------- */
var FEAT = {};
function feats(c){
  var key = c.n + '|' + (c.o || '').length + '|' + (c.type || '');
  if(FEAT[key]) return FEAT[key];
  var o = tx(c), rs = rest(o), R = rolesFor(c), t = c.type || '', f = { en:{}, pay:{}, R:R };
  var land = isLand(c), spell = /\b(?:Instant|Sorcery)\b/.test(t), perm = !spell;
  f.land = land; f.spell = spell;
  TH.forEach(function(th){
    var w = th.en(c, o, rs, R); if(w) f.en[th.k] = w;
    if(th.pay(c, o, rs, R)) f.pay[th.k] = 1;
  });
  // Recursion: getting cards back from the graveyard. Only itself counts half. Lands too (Buried Ruin).
  var recOther = /return [^.]*?cards? [^.]*?from (?:your|a) graveyard to (?:your hand|the battlefield)|(?:cast|play) [^.]*?(?:cards?|spells?) from your graveyard|put [^.]*?cards? [^.]*?from (?:your|a) graveyard (?:onto the battlefield|into your hand)/.test(o);
  var recSelf = /\bflashback\b|\bretrace\b|\bunearth\b|\bescape\b|\bdisturb\b|\bembalm\b|\beternalize\b|\bjump-start\b|\bencore\b|return ~ from your graveyard/.test(o);
  f.rec = recOther ? 1 : recSelf ? 0.5 : 0;
  if(land){ FEAT[key] = f; return f; }
  var lines = o.split('\n');
  // An activated ability. Loyalty abilities ("+1:", "-2:") and "activate only as a sorcery" are
  // sorcery speed, so they never make a card instant-speed interaction.
  function act(L){ return /^[^:"]{0,70}: /.test(L) && !/^[+\u2212-]?(?:\d+|x): /.test(L) && !/activate only as a sorcery/.test(L); }
  // Card draw. Repeatable draw weighs 1.5, a one-shot of two or more cards 1, a single card 0.5.
  var drawLine = /\bdraws? (?:a|an|one|two|three|four|five|six|seven|x|that many|\w+) cards?|draw cards equal|exile the top [^.]*you may (?:play|cast)|look at the top [^.]* put [^.]* into your hand/;
  // Impulse draw across two sentences ("Exile the top two cards. Until the end of your
  // next turn, you may play those cards.") is card draw too; rolesOf misses it.
  var impulse = /exile the top [^.]*?cards?[^.]*?\.\s*(?:until [^.]*?,\s*)?(?:you may (?:play|cast)|during your next turn)/.test(o) ||
    /reveal the top card of your library[^.]*?(?:and )?put (?:that card|it) into your hand/.test(o);
  if(impulse && !R.draw){ f.rep = perm && /\bwhenever\b|\bat the beginning of\b/.test(o); f.drawW = f.rep ? 1.5 : 0.75; f.impulse = true; }
  else if(R.draw){
    var rep = false, big = false, loot = /draws? [^.]*?, then discards?|discard [^.]*?\. if you do, draw|\bconniv/.test(o);
    lines.forEach(function(L){
      if(!drawLine.test(L)) return;
      if(perm && (/\bwhenever\b|\bat the beginning of\b/.test(L) || act(L)) && !/^when ~ enters/.test(L)) rep = true;
      if(/draws? (?:two|three|four|five|six|seven|x|that many)|draw cards equal|draws? cards equal/.test(L)) big = true;
    });
    if(/each player discards (?:their|his or her) hand/.test(o)) big = rep || big;
    f.rep = rep;
    f.drawW = rep ? 1.5 : (big && !loot) ? 1 : 0.5;
    // Draw N then discard N (Faithless Looting), or discard then draw the same number: no cards gained.
    var noLoot = o.replace(/draws? (a|one|two|three|four|x) cards?, then discards? \1 cards?|discards? (a|one|two|three) cards?[^.]*?\. if you do, draws? \2 cards?/g, ' ');
    if(noLoot !== o && !drawLine.test(noLoot)){ f.drawW = 0; f.loot = true; }
  } else f.drawW = 0;
  // Card selection: scry, surveil, look at the top, impulse draw, loot and rummage.
  f.sel = impulse || /\bscry \d|\bsurveil \d|look at the top|reveal the top|exile the top [^.]*you may (?:play|cast)|, then discard|discard [^.]*?\. if you do, draw|additional cost[^.]*?discard|\bconniv|\bexplores?\b|you may (?:play|cast) [^.]*?from the top of your library/.test(o);
  f.counter = /\bcounter target\b|\bcounter (?:that|it|all)\b/.test(o) && !/counter target activated/.test(o);
  f.removal = !!R.removal || f.counter || /(?:owner of )?target (?:nonland )?(?:permanent|creature|artifact|enchantment)[^.]*?(?:shuffles it into|on (?:the )?(?:top|bottom) of) (?:its|their) (?:owner's )?library/.test(o);
  f.mana = /\badd \{|\badd one mana|\badd (?:two|three|x) mana|\badds? an additional \{|\bsearch your library for [^.]*?\blands? cards?/.test(o);
  // Removal quality: pings (1 or 2 damage), hits only on players or planeswalkers,
  // and colour-hosers ("if it's blue") count half.
  if(f.removal){
    var hard = /\b(?:destroy|exile) (?:up to (?:one|two|x) )?(?:another )?target|return (?:up to one )?target [^.]*? to (?:its|their) owner'?s? hand|counter target|target creature (?:an opponent controls )?gets -\d|fights? (?:target|another|up to)|target (?:player|opponent) sacrifices|deals? (?:[3-9]|\d\d|x|that much) damage|damage equal to/.test(o);
    var narrow = /if (?:it's|it is) (?:blue|black|red|green|white)|target (?:blue|black|red|green|white) /.test(o);
    f.remW = hard && !narrow ? 1 : 0.5;
  } else f.remW = 0;
  f.wipe = !!R.wipe || /then sacrifices the rest|sacrifices all (?:other )?(?:creatures|nonland permanents)/.test(o);
  f.protection = !!R.protection || /spells you control can't be countered|opponents can't cast spells (?:or activate [^.]*?)?during your turn|during your turn, your opponents can't cast|creatures you control have [^.]*?\bward\b|choose new targets for target spell|(?:you control|target creature|target permanent|your commander|equipped creature|enchanted creature|creatures|permanents)[^.]*?\b(?:gains?|have|has) [^.]*?\b(?:hexproof|indestructible|shroud|protection)|phases? out/.test(o);
  var interact = f.removal || f.wipe || f.protection;
  var flash = (c.kw || []).indexOf('Flash') >= 0;
  f.instant = interact && (/\bInstant\b/.test(t) || flash || (perm && lines.some(function(L){ return act(L) && /destroy|exile|damage|counter target|return target|-\d+\/-\d+|hexproof|indestructible|shroud|protection|phases? out|new targets|sacrifices/.test(L); })));
  // Tutors: any search for a nonland card. Unrestricted ones ("a card") are the strongest.
  var tm = o.match(/search your library (?:and\/or graveyard |or graveyard )?for (?:a|an|any number of|up to \w+|two|three|x) ([^.]*?)cards?\b/);
  f.tutor = !!R.tutor || !!(tm && !/^(?:basic )?(?:snow )?(?:land|forest|plains|island|swamp|mountain|basic)/.test(tm[1].trim()));
  f.tutorAny = !!tm && tm[1].trim() === '' ;
  // Cost reducers ("spells you cast cost {1} less") do ramp's job.
  f.reducer = /spells (?:you cast )?cost \{\d\} less/.test(o);
  // "Spend mana as though it were mana of any color" reads as ramp to rolesOf; it is not.
  f.ramp = (!!R.ramp && !(/as though it were mana of any (?:color|type)/.test(o) && !/\badd \{|\badd one mana|\bcreate (?:a|two|three|x) treasure/.test(o))) || f.reducer;
  f.cheap = f.ramp && c.mv <= 2;
  // Fast mana: free or 1-mana rocks that make 2 or more, and rituals.
  f.ritual = spell && /\badd (?:\{|x |one mana|two mana|three mana|an amount)/.test(o);
  f.fast = (f.ramp && (c.mv === 0 || (c.mv <= 1 && /add \{[^}]+\}\{[^}]+\}|add (?:two|three) mana/.test(o)))) || f.ritual;
  // Finishers: the rules' win-condition text plus scaling damage and sacrifice outlets that hit players.
  f.fin = !!R.wincon || /deals? damage equal to the number of|deals? damage to (?:any target|target (?:player|opponent)|each opponent)[^.]*?equal to the number of|deals? (?:\d+|x) damage to (?:each opponent|target (?:player|opponent)|any target)[^.]*?for each|(?:each opponent|target (?:player|opponent)|defending player) loses (?:\d+|x) life[^.]*?for each|sacrifice (?:a|another) [a-z]+[^:]*?: [^.]*?(?:damage to any target|each opponent loses|damage to (?:target|each) (?:player|opponent))|gets? \+\d+\/\+\d+ (?:until end of turn )?for each|attacking creatures? (?:you control )?get \+|put [^.]*?\+1\/\+1 counters? on each (?:other )?creature you control|can't block creatures you control|creatures you control can't be blocked/.test(o);
  // A damage amplifier (Torbran, Fiery Emancipation) is a finisher when the deck pings or goes wide;
  // ctx() decides that per deck.
  f.amp = DMG_AMP.test(o);
  // Big threats: creatures costing 5 or more with evasion, and X creatures with trample.
  // They end games through combat; the finishers part counts them half.
  var kw = (c.kw || []).join(' ');
  // Trampling creatures that keep growing (hydras) at any mana value count too.
  var grows = /put (?:a|an|one|two|x|that many|\w+) \+1\/\+1 counters? on ~|double the number of \+1\/\+1 counters on ~|~ enters with [^.]*?\+1\/\+1 counters?/.test(o);
  f.threat = !f.fin && /\bCreature\b/.test(t) && ((c.mv >= 5 && /Trample|Flying|Double strike|Menace|Shadow/.test(kw)) || (/\{X\}/.test(c.cost || '') && /Trample/.test(kw)) || (c.mv >= 4 && /~ can't be blocked/.test(o)) ||
    (grows && (/Trample/.test(kw) || /~ has trample|~ gains trample/.test(o))));
  f.extra = !!R.extra; f.mld = !!R.mld;
  // An extra turn that comes back (buyback, returns to hand, copies): chained extra turns.
  f.extraRep = f.extra && /\bbuyback\b|return ~ to (?:its owner's|your) hand|shuffle ~ into|copy (?:it|~|that spell)|~ from your graveyard/.test(o);
  FEAT[key] = f;
  return f;
}
// Jobs that keep a card off the "works with nothing" list. The spec names the first six;
// finishers are added so a deck's win condition is never offered as a cut.
var STAPLE = { ramp:1, draw:1, removal:1, wipes:1, protection:1, tutor:1, wincon:1 };
// A card's jobs. His own correction (S.roleFix) wins outright; otherwise the deck
// entry's job plus every job the rules text shows.
function jobsOf(r){
  var fix = fixOf(r.n), j = {};
  if(fix){ j[fix] = 1; return j; }
  if(r.role && r.role !== 'commander') j[r.role] = 1;
  var f = r.f;
  if(f.land){ j.lands = 1; return j; }
  if(f.ramp) j.ramp = 1;
  if(f.tutor) j.tutor = 1;
  if(f.drawW) j.draw = 1;
  if(f.removal) j.removal = 1;
  if(f.wipe) j.wipes = 1; if(f.protection) j.protection = 1; if(f.fin) j.wincon = 1;
  return j;
}

/* ---------- the per-deck picture, cached until the deck changes ---------- */
function sig(){
  var d = S.deck || [], parts = [];
  for(var i = 0; i < d.length; i++) parts.push(d[i].n + ':' + (d[i].role || ''));
  var p = S.pool || [];
  return [S.cmd ? S.cmd.n : '', S.partner ? S.partner.n : '', S.bracket, 'dec26:' + (S.gcNames || []).length, p.length, p.length ? p[0].n : '',
    JSON.stringify(S.roleFix || {}), JSON.stringify(S.house || {}), lc(S.refuseText).length, parts.join('|')].join('#');
}
function basicStub(d){ return { n:d.n, prod:d.prod || [basicColour(d.n)], type:'Basic Land', o:'', cost:'', mv:0, ci:[], kw:[] }; }
var CTX = { key:'', v:null };
function ctx(){
  if(!has()) return { ok:false, why:'No deck is open.', rows:[], themes:[], by:{} };
  var key = sig();
  if(CTX.key === key && CTX.v) return CTX.v;
  var rows = [], by = {};
  cmdCards().forEach(function(c){
    var r = { n:c.n, q:1, c:c, role:'commander', cmd:true, basic:false, must:true, d:null };
    rows.push(r); by[lc(c.n)] = r;
  });
  (S.deck || []).forEach(function(d){
    var k = lc(d.n); if(by[k]){ by[k].q++; return; }
    var c = pcard(d.n), miss = false;
    if(!c && d.basic) c = basicStub(d);
    if(!c){ c = { n:d.n, mv:d.mv || 0, cost:'', type:'', o:'', ci:[], prod:[], kw:[], stats:{}, legal:'legal', missing:true }; miss = true; }
    var r = { n:d.n, q:1, c:c, role:d.role || 'synergy', cmd:false, basic:!!d.basic || isBasic(c), must:!!d.must, d:d, missing:miss };
    rows.push(r); by[k] = r;
  });
  rows.forEach(function(r){ r.f = feats(r.c); r.jobs = jobsOf(r); r.gc = !r.basic && !r.missing ? isGc(r.c) : !!(r.d && r.d.gc); });
  var X = { ok:!!S.pool, why:S.pool ? '' : 'Card data is not loaded yet, so these numbers are incomplete.', key:key, rows:rows, by:by };
  X.names = {}; rows.forEach(function(r){ X.names[lc(r.n)] = 1; X.names[front(r.n)] = 1; });
  X.gcs = rows.filter(function(r){ return r.gc; }).map(function(r){ return r.n; });
  X.themes = buildThemes(X);
  // A damage amplifier (Torbran, Fiery Emancipation) ends games in a deck that pings or goes wide.
  var wide = X.themes.some(function(h){ return h.active && h.v >= 0.35 && (h.t.k === 'tokens' || h.t.k === 'combat' || h.t.k === 'sacrifice' || h.t.tribe); });
  var pings = rows.some(function(r){ return !r.basic && !r.missing && !r.f.land && /deals? (?:1|2|x|that much) damage to (?:any target|each opponent|target (?:player|opponent)|each player|any other target)/.test(tx(r.c)); });
  if(wide || pings) rows.forEach(function(r){ if(r.f.amp && !fixOf(r.n)) r.jobs.wincon = 1; });
  // A deck that wins with a wide board of creatures does not want board wipes of its own.
  var gw = X.themes.filter(function(h){ return h.active && h.v >= 0.7 && (h.t.k === 'tokens' || h.t.k === 'counters' || h.t.tribe); })[0];
  X.goWide = gw ? gw.t.label : '';
  CTX = { key:key, v:X };
  return X;
}
// Pass the deck picture in loops: ctx() rebuilds its fingerprint on every call.
function inX(X, n){ return !!(X.names && (X.names[lc(n)] || X.names[front(n)])); }
// The page's house() and gcLimit() create S.house when it is missing; these only read.
function hs(){ return S.house || {}; }
function gcLim(){ var h = hs(); return h.gc != null && h.gc !== '' ? +h.gc : (BRACKETS[S.bracket] || BRACKETS[3]).gc; }
function earlyLim(){ var v = +hs().early; return v > 0 ? v : 6; }
function rowOf(n){ var X = ctx(); return X.by[lc(n)] || X.rows.filter(function(r){ return sameName(r.n, n) || sameName(n, r.n); })[0] || null; }

function deckTribes(rows){
  var cmdT = [], count = {};
  rows.forEach(function(r){
    if(r.basic || r.missing) return;
    var ts = creatureTypes(r.c);
    if(r.cmd) ts.forEach(function(t){ if(cmdT.indexOf(t) < 0) cmdT.push(t); });
    else ts.forEach(function(t){ count[t] = (count[t] || 0) + r.q; });
  });
  var main = cmdT.slice().sort(function(a, b){ return (count[b] || 0) - (count[a] || 0); })[0];
  var list = cmdT.slice();
  Object.keys(count).forEach(function(t){ if(count[t] >= 8 && list.indexOf(t) < 0) list.push(t); });
  if(!main) main = list.slice().sort(function(a, b){ return (count[b] || 0) - (count[a] || 0); })[0];
  return list.map(function(t){ return tribeTheme(t, t === main); });
}
// en/pay of any theme for any card (static themes come from the cached feats).
var TRIB = {};
function tribeRead(t, c){
  var k = t.k + (t.main ? '*' : '') + '|' + c.n + '|' + (c.o || '').length;
  if(TRIB[k]) return TRIB[k];
  var o = tx(c);
  return (TRIB[k] = { en:t.en(c, o, rest(o), rolesFor(c)) || 0, pay:!!t.pay(c, o, rest(o), rolesFor(c)) });
}
function enOf(t, c){ return t.tribe ? tribeRead(t, c).en : feats(c).en[t.k] || 0; }
function payOf(t, c){ return t.tribe ? tribeRead(t, c).pay : !!feats(c).pay[t.k]; }
function buildThemes(X){
  var list = TH.concat(deckTribes(X.rows)), out = [];
  list.forEach(function(t){
    var en = [], pay = [], Ew = 0, Pw = 0, cm = '';
    X.rows.forEach(function(r){
      if(r.basic || r.missing) return;
      var w = enOf(t, r.c), p = payOf(t, r.c), m = r.cmd ? 3 : 1;
      if(w){ en.push(r); Ew += w * m; if(r.cmd) cm = 'enabler'; }
      if(p){ pay.push(r); Pw += m; if(r.cmd) cm = cm ? 'both' : 'payoff'; }
    });
    var sE = Math.min(1, Ew / t.full), sP = Math.min(1, Pw / t.pf), v = sE * sP;
    var active = pay.length > 0 && en.length > 0 && !(pay.length === 1 && en.length === 1 && pay[0] === en[0]);
    out.push({ t:t, enRows:en, payRows:pay, E:Ew, P:Pw, v:v, cmd:cm, active:active,
      rank:v + (cm ? 0.15 : 0) + Math.min(0.1, (Ew + Pw) / 400) });
  });
  out.sort(function(a, b){ return b.rank - a.rank; });
  return out;
}
function byStrength(rows){
  return rows.slice().sort(function(a, b){ return (b.cmd - a.cmd) || (safeScore(b.c) - safeScore(a.c)); }).map(function(r){ return r.n; });
}

/* ============ ENGINE.cards ============ */
E.cards = function(){
  try{
    return ctx().rows.map(function(r){
      var role = fixOf(r.n) || (r.cmd ? (r.f.land ? 'lands' : primaryRole(Object.assign({}, r.c, { roles:rolesFor(r.c) }))) : r.role);
      return { n:r.n, q:r.q, c:r.c, role:role, cmd:r.cmd };
    });
  }catch(e){ return withNote([], 'Could not read the deck: ' + e.message); }
};

/* ============ ENGINE.themes ============ */
E.themes = function(){
  try{
    var X = ctx();
    var out = X.themes.filter(function(h){ return h.active; }).map(function(h){
      var t = h.t, strength = h.v >= 0.7 ? 'strong' : h.v >= 0.35 ? 'ok' : 'thin';
      var ne = h.enRows.length, np = h.payRows.length;
      var note = (ne === 1 ? '1 card ' + t.enW : ne + ' cards ' + t.enN) + ' and ' + (np === 1 ? '1 card ' + t.payW : np + ' cards ' + t.payN) + '.';
      if(h.cmd) note += ' Your commander ' + (h.cmd === 'both' ? t.enW + ' and ' + t.payW : h.cmd === 'enabler' ? t.enW : t.payW) + '.';
      return { key:t.k, label:t.label, enablers:byStrength(h.enRows), payoffs:byStrength(h.payRows), strength:strength, note:note,
        score:r2(h.v), cmd:h.cmd || null };
    });
    return withNote(out, X.ok ? (out.length ? '' : 'No theme has both cards that feed it and cards that reward it.') : X.why);
  }catch(e){ return withNote([], 'Could not read the themes: ' + e.message); }
};

/* ============ combos (Commander Spellbook, combos.json) ============ */
var CB = { key:'', res:null, p:null };
function namesSig(){ return (S.cmd ? S.cmd.n : '') + '|' + (S.partner ? S.partner.n : '') + '|' + (S.deck || []).map(function(d){ return d.n; }).sort().join('|') + '|' + S.bracket + '|' + (S.pool ? S.pool.length : 0); }
function cardForName(n){ if(S.cmd && sameName(S.cmd.n, n)) return S.cmd; if(S.partner && sameName(S.partner.n, n)) return S.partner; return pcard(n); }
// Does a combo break the rules of bracket tb? Same rule as the Check step's
// comboBreaksBracket, with the target bracket as a parameter. House rules apply
// only at his own bracket.
function breaksAt(o, tb){
  var mode = tb === bk() ? (hs().combo || '') : '', two = twoCardWin(o);
  function early(){
    var mv = o.cards.reduce(function(s, n){ var c = cardForName(n); return s + (c ? c.mv : 3); }, 0);
    return mv + (o.mvNeeded || 0) <= earlyLim();
  }
  // Combos whose result wipes out lands count as mass land destruction.
  if(tb <= 4 && /land (?:denial|destruction)/i.test(o.result || '') && !(tb === bk() && hs().mld)) return true;
  if(mode === 'any') return false;
  if(mode === 'none') return two;
  if(mode === 'late') return two && early();
  // Brackets 1 to 3 allow no two-card combos, early or late (Wizards, 14 Dec 2026).
  return tb <= 3 && two;
}
function comboList(){
  // A what-if keeps the real deck's combos that it still holds all of, and gains the ones it completes.
  if(WIF.on){ var Xw = ctx(); return WIF.combos.filter(function(o){ return o.cards.every(function(n){ return inX(Xw, n); }); }); }
  if(CB.res && CB.key === namesSig()) return CB.res.inDeck;
  var lc2 = S.lastCheck && S.lastCheck.combos;
  if(lc2 && lc2.length){ var X = ctx(); return lc2.filter(function(o){ return !o.req && o.cards.every(function(n){ return inX(X, n); }); }).map(function(o){
    return { cards:o.cards, result:o.res, bracketTag:o.tag, tag:tagName(o.tag), inf:o.inf, mvNeeded:o.mvNeeded, pop:o.pop, id:o.id, req:o.req };
  }); }
  return [];
}
function nearList(){
  if(CB.res && CB.key === namesSig()) return CB.res.near;
  return ((S.lastCheck && S.lastCheck.near) || []).filter(function(o){ return !o.req; }).map(function(o){ return { cards:o.cards, missing:o.missing, result:o.res, inf:o.inf, mvNeeded:o.mvNeeded, id:o.id }; });
}
// Every combo this deck is one named card away from (not only the 30 the page lists), for the
// suggestion lists: a card that would complete one never comes in as a plain upgrade.
function nearAllList(){ return CB.res && CB.key === namesSig() ? (CB.res.nearAll || CB.res.near) : nearList(); }
E.combos = function(){
  if(!has()) return Promise.resolve({ inDeck:[], near:[], note:'No deck is open.' });
  var key = namesSig();
  if(CB.res && CB.key === key) return Promise.resolve(CB.res);
  if(CB.p && CB.pkey === key) return CB.p;
  CB.pkey = key;
  CB.p = (async function(){
    var res = { inDeck:[], near:[], note:'' };
    var data;
    try{ data = await loadCombos(); }catch(e){ res.note = 'The combo list did not load (' + e.message + '), so combos were not checked.'; return res; }
    var have = {};
    [S.cmd, S.partner].filter(Boolean).map(function(c){ return c.n; }).concat((S.deck || []).map(function(d){ return d.n; }))
      .forEach(function(n){ have[lc(n)] = 1; have[front(n)] = 1; });
    var names = data.names, inIdx = new Array(names.length);
    for(var i = 0; i < names.length; i++) inIdx[i] = !!(have[lc(names[i])] || have[front(names[i])]);
    // req: how many more cards "of a kind" Spellbook's combo also needs (such as "a creature with
    // persist"). The deck may not have one, so those are kept apart (cond) and never count as a combo
    // in the deck, or as one card away.
    // Two cards away too (Tom, 2026-10-21: "the combos Im 1 or 2 cards away from"): at least one piece in the deck.
    var inDeck = [], near = [], near2 = [], cond = [];
    data.v.forEach(function(v){
      var pcs = v[0], miss = -1, miss2 = -1, nm = 0;
      for(var j = 0; j < pcs.length; j++){ if(!inIdx[pcs[j]]){ nm++; if(nm > 2) return; if(nm === 1) miss = pcs[j]; else miss2 = pcs[j]; } }
      if(nm && pcs.length < 2) return;   // a one-card "combo" is not one card away from anything
      if(nm === 2 && pcs.length < 3) return;   // two missing of two: nothing of it is in the deck
      var o = { cards:pcs.map(function(x){ return names[x]; }), result:v[4], bracketTag:v[1], tag:tagName(v[1]), mvNeeded:v[2], inf:!!v[3],
        id:v[5], req:v[6] || 0, pop:v[7] || 0, url:'https://commanderspellbook.com/combo/' + v[5] + '/' };
      if(o.req){ if(!nm) cond.push(o); return; }
      if(!nm) inDeck.push(o); else if(nm === 1){ o.missing = names[miss]; near.push(o); } else { o.missing2 = [names[miss], names[miss2]]; near2.push(o); }
    });
    cond.sort(function(a, b){ return b.pop - a.pop; });
    res.cond = cond;
    inDeck.sort(function(a, b){ return b.pop - a.pop; });
    inDeck.forEach(function(o){
      o.mv = o.cards.reduce(function(s, n){ var c = cardForName(n); return s + (c ? c.mv : 3); }, 0) + (o.mvNeeded || 0);
      o.breaks = breaksAt(o, bk());
    });
    near.sort(function(a, b){ return b.pop - a.pop; });
    // The missing piece must be legal, in colours, out already and not refused.
    near2.sort(function(a, b){ return b.pop - a.pop; });
    var want = uniq(near.slice(0, 600).map(function(o){ return o.missing; }).concat(near2.slice(0, 500).reduce(function(l, o){ return l.concat(o.missing2); }, []))).slice(0, 450);
    var got = {}, ask = [];
    want.forEach(function(n){ var c = pcard(n); if(c) got[lc(n)] = c; else ask.push({ n:n }); });
    if(ask.length){
      try{ var sc = await sfCollection(ask); Object.keys(sc.cards).forEach(function(k){ got[k] = sc.cards[k]; }); }
      catch(e){ res.note = 'Scryfall did not answer, so some near combos could not be checked.'; }
    }
    var per = {}, keep = [];
    near.forEach(function(o){
      if(keep.length >= 150) return;
      var c = got[lc(o.missing)];
      if(!c || !okAdd(c)) return;
      if((per[o.missing] = (per[o.missing] || 0) + 1) > 6) return;
      o.c = c; o.breaks = breaksAt(o, bk()); keep.push(o);
    });
    var per2 = {}, keep2 = [];
    near2.forEach(function(o){
      if(keep2.length >= 150) return;
      var a = got[lc(o.missing2[0])], b = got[lc(o.missing2[1])];
      if(!a || !b || !okAdd(a) || !okAdd(b)) return;
      var pk = o.missing2.slice().sort().join('|');
      if((per2[pk] = (per2[pk] || 0) + 1) > 2) return;
      o.c2 = [a, b]; o.breaks = breaksAt(o, bk()); keep2.push(o);
    });
    res.inDeck = inDeck; res.near = keep; res.near2 = keep2;
    res.nearAll = near.map(function(o){ return { cards:o.cards, missing:o.missing, result:o.result, inf:o.inf, mvNeeded:o.mvNeeded, id:o.id }; });
    if(!inDeck.length && !res.note) res.note = 'Commander Spellbook lists no combo made only of cards in this deck.';
    CB.res = res; CB.key = key;
    return res;
  })();
  CB.p.then(function(){ CB.p = null; }, function(){ CB.p = null; });
  return CB.p;
};

/* ============ ENGINE.links and cardLinks ============ */
function buildLinks(X){
  // Rebuilt when the full combo list arrives after the first call.
  var ck = comboList().length + (CB.res && CB.key === namesSig() ? 'c' : 'l') + '|' + ((S.plan && S.plan.at) || '');
  if(X.links && X.linksCk === ck) return X.links;
  X.linksCk = ck;
  var by = {}, per = {};
  function add(a, b, why, w){
    var m = by[a] || (by[a] = {}), e = m[b] || (m[b] = { n:b, why:[], w:0 });
    if(e.why.indexOf(why) < 0) e.why.push(why);
    e.w = Math.max(e.w, w);
  }
  // Engine weight: each theme a card sits in adds the square root of its partners
  // there (tribal counts 0.6, it links almost everything); each combo adds 2.5 (up to 4).
  function eng(n, k, v){ var m = per[n] || (per[n] = {}); m[k] = (m[k] || 0) + v; }
  // C (Tom picked it 2026-10-21): a payoff that triggers on the theme ("whenever a token enters") weighs 1.5, a
  // standing reward ("creatures you control get +1/+1") 1. A: links from Claude's plan map (S.plan) weigh more:
  // a pair Claude named 3, two cards in the same plan where one drives it 2.
  var trig = /\bwhenever\b|\bat the beginning of\b|\bif [^.]*would\b/;
  X.themes.forEach(function(h){
    if(!h.active) return;
    h.enRows.forEach(function(e){
      h.payRows.forEach(function(p){
        if(e === p) return;
        var w = trig.test(tx(p.c)) ? 1.5 : 1;
        add(e.n, p.n, h.t.payW, w);
        add(p.n, e.n, h.t.enW, w);
        eng(e.n, h.t.k, 1); eng(p.n, h.t.k, 1);
      });
    });
  });
  var PM = planMap(X);
  if(PM){
    PM.pairs.forEach(function(pr){ if(pr.a && pr.b && pr.a !== pr.b){ add(pr.a.n, pr.b.n, 'plan: ' + pr.why, 3); add(pr.b.n, pr.a.n, 'plan: ' + pr.why, 3); eng(pr.a.n, 'plan', 2); eng(pr.b.n, 'plan', 2); } });
    PM.plans.forEach(function(pl){
      var drive = pl.rows.filter(function(x){ return x.part === 'engine' || x.part === 'payoff'; }), rest = pl.rows.filter(function(x){ return x.part === 'enabler' || x.part === 'support'; });
      drive.forEach(function(a){ rest.concat(drive).forEach(function(b){ if(a.r !== b.r){ add(a.r.n, b.r.n, 'plan: ' + pl.name, 2); add(b.r.n, a.r.n, 'plan: ' + pl.name, 2); } }); eng(a.r.n, 'plan', 1); });
    });
  }
  var cw = {};
  comboList().forEach(function(o){
    var pcs = o.cards.map(rowOf).filter(Boolean);
    pcs.forEach(function(a){ cw[a.n] = (cw[a.n] || 0) + 1; pcs.forEach(function(b){ if(a !== b) add(a.n, b.n, 'combo: ' + o.result, 3); }); });
  });
  var byCard = {}, engines = [], loners = [];
  X.rows.forEach(function(r){
    if(r.basic) return;
    var m = by[r.n] || {};
    var list = Object.keys(m).map(function(k){ return m[k]; }).sort(function(a, b){ return b.w - a.w || (a.n < b.n ? -1 : 1); })
      .map(function(e){ return { n:e.n, why:e.why.slice(0, 2).join('; '), w:e.w }; });
    byCard[r.n] = list;
    if(list.length){
      if(!r.f.land){
        var pm = per[r.n] || {}, s = 2.5 * Math.min(4, cw[r.n] || 0);
        Object.keys(pm).forEach(function(k){ s += Math.sqrt(pm[k]) * (k.indexOf('tribe:') === 0 ? 0.6 : 1); });
        if(r.cmd) s *= 1.5;   // the commander is always on hand, so it is the centre of the deck
        engines.push({ n:r.n, count:list.length, score:r1(s), themes:Object.keys(pm).length });
      }
    }
    else if(!r.cmd && !r.f.land && !r.missing && !Object.keys(r.jobs).some(function(j){ return STAPLE[j]; })) loners.push(r.n);
  });
  engines.sort(function(a, b){ return b.score - a.score || b.count - a.count; });
  X.links = { byCard:byCard, engines:engines.slice(0, 12), loners:loners };
  return X.links;
}
E.links = function(){
  try{
    var X = ctx(), L = buildLinks(X);
    return { byCard:L.byCard, engines:L.engines, loners:L.loners, note:X.ok ? '' : X.why };
  }catch(e){ return { byCard:{}, engines:[], loners:[], note:'Could not read the links: ' + e.message }; }
};
E.cardLinks = function(name, card){
  try{
    var L = buildLinks(ctx());
    if(L.byCard[name]) return L.byCard[name];
    var k = Object.keys(L.byCard).filter(function(x){ return sameName(x, name) || sameName(name, x); })[0];
    if(k) return L.byCard[k];
    // A card not in the deck: what it would work with. A card fetched from Scryfall for the card
    // sheet (a combo piece, a searched card) is not in the pool, so the caller may pass it.
    var c = pcard(name) || (card && card.n && card.type ? card : null); if(!c) return [];
    var X = ctx(), out = [], seen = {};
    X.themes.forEach(function(h){
      if(!h.active) return;
      var e = enOf(h.t, c), p = payOf(h.t, c);
      if(e) h.payRows.forEach(function(r){ if(!seen[r.n]){ seen[r.n] = 1; out.push({ n:r.n, why:h.t.payW }); } });
      if(p) h.enRows.forEach(function(r){ if(!seen[r.n]){ seen[r.n] = 1; out.push({ n:r.n, why:h.t.enW }); } });
    });
    return out;
  }catch(e){ return []; }
};

// The separate ways the deck ends a game. Each finisher (and big threat) goes in one way by its text; a way's
// strength is the chance to draw at least one of its cards by turn 8 (seeAtLeast), so a way held up by
// one card is thin and a second card makes it real. Combos: the chance to draw every piece but the commander
// of at least one of them; the commander,
// always at hand, counts 1 when it is a threat. -> { ways, list:[{ k, label, n, p, cards }] }
var WIN_WAYS = [['alt', 'Alternate win'], ['combo', 'Combos'], ['drain', 'Drain and burn'], ['amp', 'Damage doublers'], ['team', 'Team pumps and overruns'],
  ['extra', 'Extra combats and turns'], ['combat', 'Big attackers'], ['cmd', 'The commander']];
function winWay(r){
  var o = tx(r.c);
  if(/\byou win the game\b|\b(?:player|opponent)s? (?:loses|lose) the game\b/.test(o)) return 'alt';
  if(r.f.amp) return 'amp';
  if(r.f.extra || /additional combat phase/.test(o)) return 'extra';
  if(/each opponent loses|deals? [^.]*?damage[^.]*? to (?:each opponent|any target|target (?:player|opponent)|each player|any other target)|deals? damage equal to/.test(o)) return 'drain';
  if(/creatures you control (?:get|have|gain|can't be blocked)|other [a-z]+s? you control (?:get|have)|each creature (?:you control )?gets|attacking creatures|on each (?:other )?creature you control|whenever a creature you control attacks|can't block creatures you control|creatures can't block|tapped and attacking/.test(o)) return 'team';
  return 'combat';
}
function winRoutes(X, cl, cmdWhy){
  var by = {};
  X.rows.forEach(function(r){
    if(r.cmd || r.basic || r.missing || !(r.jobs.wincon || r.f.threat)) return;
    var k = winWay(r), w = by[k] = by[k] || { n:0, cards:[] };
    w.n += (r.jobs.wincon ? 1 : 0.5) * (r.q || 1); w.cards.push(r.n);
  });
  var miss = 1, cmdN = X.rows.filter(function(r){ return r.cmd; }).map(function(r){ return r.n; });
  cl.forEach(function(o){
    var k = o.cards.filter(function(n){ return !cmdN.some(function(c){ return sameName(n, c) || sameName(c, n); }); }).length, q = 1;
    for(var j = 0; j < k; j++) q *= (SEEN_N - j) / (99 - j);
    miss *= 1 - q;
  });
  var list = [], ways = 0;
  WIN_WAYS.forEach(function(d){
    var p, w = by[d[0]];
    if(d[0] === 'combo'){ if(!cl.length) return; p = 1 - miss; w = { n:cl.length, cards:[] }; }
    else if(d[0] === 'cmd'){ if(!cmdWhy) return; p = 1; w = { n:1, cards:X.rows.filter(function(r){ return r.cmd; }).map(function(r){ return r.n; }) }; }
    else { if(!w || !w.n) return; p = seeAtLeast(Math.round(w.n), 1) || seeAtLeast(1, 1) / 2; }
    ways += p; list.push({ k:d[0], label:d[1], n:w.n, p:p, cards:w.cards });
  });
  return { ways:ways, list:list };
}
// Why the commander is a threat on its own, or '' when it is not.
function cmdThreat(X){
  var cl = comboList(), top = X.themes.filter(function(h){ return h.active; })[0], why = '';
  X.rows.filter(function(r){ return r.cmd; }).forEach(function(r){
    if(why) return;
    if(r.f.fin || r.f.threat) why = r.n + ' ends games on its own text.';
    else if(cl.some(function(o){ return o.cards.some(function(n){ return sameName(n, r.n) || sameName(r.n, n); }); })) why = r.n + ' is part of a combo in the deck.';
    else if(top && top.cmd && top.v >= 0.3) why = r.n + ' drives the strongest theme (' + top.t.label + ').';
    else if(payOf(THK.voltron, r.c)) why = r.n + ' wins by suiting up.';
  });
  return why;
}

/* ============ goldfish simulation (the Check step's simulate, run small and cached) ============ */
var SIM = { key:'', v:null };
function sim(X){
  if(WIF.on) return WIF.sim;   // a what-if reuses the real deck's test games: 800 shuffles per swap is too slow
  var key = X.key + '|' + comboList().length;
  if(SIM.key === key) return SIM.v;
  var v = null, added = false;
  try{
    if(winsOk() && BRACKETS[S.bracket] && S.pool){
      // A commander that is a threat counts as one of the two win cards, the way the
      // Check step counts a commander he marked as a win condition. Undone below.
      if(cmdThreat(X) && S.wins.indexOf('cmdr') < 0){ S.wins.push('cmdr'); added = true; }
      // The Check step's simulation, with this engine's reading of what wins: its
      // finishers and big threats count as win cards, and his job corrections apply.
      var cards = (S.deck || []).map(function(d){
        var r = X.by[lc(d.n)]; if(!r || r.missing) return null;
        var roles = Object.assign({}, rolesFor(r.c));
        if(r.jobs.wincon || r.f.threat) roles.wincon = 1; else delete roles.wincon;
        if(r.jobs.ramp) roles.ramp = 1; else delete roles.ramp;
        return Object.assign({}, r.c, { roles:roles });
      }).filter(Boolean);
      v = simulate(cards, 800, comboList());
    }
  }catch(e){ v = null; }
  finally{ if(added){ var i = S.wins.indexOf('cmdr'); if(i >= 0) S.wins.splice(i, 1); } }
  SIM = { key:key, v:v };
  return v;
}

/* ============ ENGINE.pillars ============
   Brewing Station's own estimate, not an official rating. Each pillar is built from
   parts; each part compares what the deck has with a target for its bracket.
   A part scores with diminishing returns: 1 - e^(-1.9 x have/want), so meeting the
   target gives 85% of the part, half the target 61%, double the target 98%.
   "Lower is better" parts (average mana value, goldfish turn) use (want/have)^power
   as the ratio; "close to" parts (land count) fall off either side of the target.
   The pillar is the weighted average of its parts, times 10.

   Targets per bracket (rules of thumb, tuned to 99-card decks):
                        B1    B2    B3    B4    B5     what it counts                                   */
var TARGET = {
  draw:              [6,    8,    10,   11,   12],  // card draw, weighted: repeatable 1.5, 2+ cards 1, one card 0.5
  tutor:             [0,    0,    3,    5,    8],   // tutors for nonland cards (not scored at 1 and 2)
  selection:         [2,    3,    4,    5,    6],   // scry, surveil, look at the top, impulse, loot
  recursion:         [1,    1,    2,    2,    2],   // getting cards back from the graveyard (self-only counts half)
  avgMv:             [3.5,  3.3,  3.1,  2.8,  2.2], // average mana value of the spells (lower is better)
  ramp:              [8,    9,    10,   12,   14],  // ramp pieces
  cheapRamp:         [3,    4,    6,    8,    11],  // ramp that costs 2 mana or less
  fastMana:          [0,    0,    1,    3,    6],   // free or 1-mana rocks that make 2+, rituals
  removal:           [5,    6,    8,    10,   12],  // targeted removal (counterspells count too)
  wipes:             [1,    2,    2,    2,    1],   // board wipes
  counterspells:     [0,    1,    2,    3,    6],   // only scored when blue is in the deck
  protection:        [2,    2,    3,    4,    4],   // hexproof, indestructible, redirects, ward
  instantShare:      [0.3,  0.4,  0.5,  0.6,  0.75],// share of the interaction that works at instant speed
  finishers:         [2,    3,    3,    3,    2],   // cards that end games (drain, overrun, scaling damage)
  ways:              [1.5,  2,    2.5,  2.5,  2.5], // separate ways to end the game, each the chance to draw one of its cards
  combos:            [0,    0,    1,    2,    2],   // combos fully in the deck (Commander Spellbook)
  winTurn:           [10,   9,    8,    6,    4]    // goldfish win turn aimed for (lower is better)
};
var WEIGHT = {
  draw:1, tutor:0.6, selection:0.5, recursion:0.35,
  avgMv:0.8, ramp:1, cheapRamp:0.6, lands:0.8, colours:0.5, fastMana:0.4,
  removal:1, wipes:0.6, counterspells:0.5, protection:0.7, instantShare:0.5,
  ways:1.2, finishers:1, planFin:0.6, combos:0.7, commander:0.6, winTurn:0.9
};
function tgt(k){ return TARGET[k][bk() - 1]; }
function fUp(have, want){ return want > 0 ? 1 - Math.exp(-1.9 * have / want) : 1; }
function fDown(have, want, pow){ if(!(have > 0)) return 1; return 1 - Math.exp(-1.9 * Math.pow(want / have, pow)); }
function fNear(have, want, spread){ var d = (have - want) / spread; return 0.95 * Math.exp(-0.7 * d * d); }
function part(key, label, have, want, value, cards, note, weight){
  return { key:key, label:label, have:have, want:want, cards:cards || [], note:note || '',
    weight:weight == null ? (WEIGHT[key] || 0.5) : weight, value:r2(clamp(value, 0, 1)), raw:clamp(value, 0, 1), score:r1(clamp(value, 0, 1) * 10) };
}
function pillarOf(name, parts, raiseFn){
  var sw = 0, s = 0;
  parts.forEach(function(p){ if(p.weight > 0){ sw += p.weight; s += p.weight * p.value; } });
  var score = sw ? r1(10 * s / sw) : 0;
  var scored = parts.filter(function(p){ return p.weight > 0; });
  var gap = scored.slice().sort(function(a, b){ return (b.weight * (1 - b.value)) - (a.weight * (1 - a.value)); })[0];
  var head = score >= 8.5 ? 'Excellent' : score >= 7 ? 'Solid' : score >= 5 ? 'Workable' : score >= 3 ? 'Thin' : 'Weak';
  var verdict = head + ' for bracket ' + bk() + (gap && gap.value < 0.7 ? '. ' + gap.label + ' is the gap.' : '.');
  var raise = scored.filter(function(p){ return p.value < 0.8; })
    .sort(function(a, b){ return (b.weight * (1 - b.value)) - (a.weight * (1 - a.value)); })
    .map(raiseFn).filter(Boolean).slice(0, 4);
  return { score:score, verdict:verdict, parts:parts, raise:raise };
}
function namesWhere(X, fn){ return X.rows.filter(function(r){ return !r.basic && !r.missing && fn(r); }).map(function(r){ return r.n; }); }
function landCount(X){ return X.rows.reduce(function(s, r){ return s + ((!r.cmd && (r.jobs.lands || r.f.land)) ? r.q : 0); }, 0); }
function spellsOf(X){ return X.rows.filter(function(r){ return !r.cmd && !r.f.land && !r.jobs.lands && !r.missing; }); }
/* A fetch land makes no mana itself, so it counts for every colour the lands it can find in this deck make
   (Tom, 2026-11-04: the score said "1 of 5" coloured sources on a deck with 10 fetches; only "basic land"
   fetches were counted). Polluted Delta finds any Island or Swamp here, Underground Sea and the Triomes too. */
var LAND_T = { plains:'W', island:'U', swamp:'B', mountain:'R', forest:'G' };
// lands: the deck's lands as { n, c, basic }. Pages and manaTune ask through E.fetchProd, so every screen counts alike.
function fetchFinds(lands, o){
  var m = /search your library for ([^.:]*?) cards?\b/.exec(lc(o)); if(!m) return null;
  var want = Object.keys(LAND_T).filter(function(t){ return new RegExp('\\b' + t + '\\b').test(m[1]); });
  if(!want.length) return null;
  var basic = /\bbasic\b/.test(m[1]), cols = {};
  lands.forEach(function(r){
    if(!r.c) return;
    var t = lc((r.c.type || '') + ' ' + (r.basic ? r.n : ''));
    if(basic && !r.basic && !/\bbasic\b/.test(t)) return;
    if(!want.some(function(w){ return new RegExp('\\b' + w + '\\b').test(t); })) return;
    (r.c.prod && r.c.prod.length ? r.c.prod : want.filter(function(w){ return t.indexOf(w) >= 0; }).map(function(w){ return LAND_T[w]; }))
      .forEach(function(p){ cols[p] = 1; });
  });
  return Object.keys(cols);
}
function landsOf(X){ return X.rows.filter(function(r){ return !r.cmd && !r.missing && (r.jobs.lands || r.f.land); }); }
E.fetchProd = function(c, lands){ try{ return c && !(c.prod && c.prod.length) ? fetchFinds(lands, c.o || '') : null; }catch(e){ return null; } };
function sourcesOf(X){
  var out = {}, L = landsOf(X);
  X.rows.forEach(function(r){
    if(r.cmd || !(r.jobs.lands || r.f.land)) return;
    var prod = r.c.prod && r.c.prod.length ? r.c.prod : [];
    if(!prod.length){ var o = tx(r.c), ff = fetchFinds(L, r.c.o || '');
      if(ff) prod = ff;
      else if(/search your library for a basic land|any color/.test(o)) prod = S.ci || []; }
    prod.forEach(function(p){ out[p] = (out[p] || 0) + r.q; });
  });
  return out;
}
var PIL = { key:'', v:null };
E.pillars = function(){
  try{
    var X = ctx(), key = X.key + '|' + comboList().length;
    if(PIL.key === key) return PIL.v;
    if(!X.ok){
      var wait = function(){ return { score:0, verdict:X.why || 'Card data is not loaded yet.', parts:[], raise:[] }; };
      return { consistency:wait(), efficiency:wait(), interaction:wait(), wincons:wait(), ready:false, note:X.why || 'Card data is not loaded yet.' };
    }
    var b = bk(), ci = S.ci || [];
    // ---- consistency
    var drawRows = X.rows.filter(function(r){ return !r.basic && !r.missing && r.jobs.draw; });
    var drawHave = r1(drawRows.reduce(function(s, r){ return s + (r.f.drawW || 0.5); }, 0));
    var tutors = namesWhere(X, function(r){ return r.jobs.tutor; });
    var sel = namesWhere(X, function(r){ return r.f.sel; });
    var recRows = X.rows.filter(function(r){ return !r.basic && !r.missing && r.f.rec; });
    var recHave = r1(recRows.reduce(function(s, r){ return s + r.f.rec; }, 0));
    var cons = [
      part('draw', 'Card draw', drawHave, tgt('draw'), fUp(drawHave, tgt('draw')), drawRows.map(function(r){ return r.n; }),
        drawRows.filter(function(r){ return r.f.rep; }).length + ' repeatable (count 1.5), the rest count 1 for two or more cards and 0.5 for one.'),
      part('tutor', 'Tutors', tutors.length, tgt('tutor'), fUp(tutors.length, tgt('tutor')), tutors,
        tgt('tutor') ? 'Cards that search the library for a nonland card.' : 'Not needed at bracket ' + b + ', so not scored.', tgt('tutor') ? null : 0),
      part('selection', 'Card selection', sel.length, tgt('selection'), fUp(sel.length, tgt('selection')), sel, 'Scry, surveil, look at the top, cast from the top, loot.'),
      part('recursion', 'Recursion', recHave, tgt('recursion'), fUp(recHave, tgt('recursion')), recRows.map(function(r){ return r.n; }), 'Getting cards back from the graveyard. A card that only brings itself back counts half.')
    ];
    // ---- efficiency
    var spells = spellsOf(X), mvSum = 0, mvN = 0;
    spells.forEach(function(r){ mvSum += (r.c.mv || 0) * r.q; mvN += r.q; });
    var avg = mvN ? mvSum / mvN : 0;
    var ramp = namesWhere(X, function(r){ return !r.cmd && r.jobs.ramp; });
    var cheap = namesWhere(X, function(r){ return !r.cmd && r.jobs.ramp && r.c.mv <= 2; });
    var fast = namesWhere(X, function(r){ return !r.cmd && r.f.fast; });
    var lands = landCount(X);
    // Land target, a rule of thumb: 33 + 1.5 per point of average mana value, minus 1
    // for every 3 cheap ramp pieces past 4; cEDH lists run about 3 fewer.
    var landWant = Math.round(clamp(33 + 1.5 * avg - (cheap.length - 4) / 3 - (b === 5 ? 3 : 0), 28, 42));
    var sm = sim(X);
    var effParts = [
      part('avgMv', 'Average mana value', r2(avg), tgt('avgMv'), fDown(avg, tgt('avgMv'), 3), [], 'Of the ' + mvN + ' spells, lands and commander left out. Lower is faster.'),
      part('ramp', 'Ramp', ramp.length, tgt('ramp'), fUp(ramp.length, tgt('ramp')), ramp),
      part('cheapRamp', 'Ramp at 2 mana or less', cheap.length, tgt('cheapRamp'), fUp(cheap.length, tgt('cheapRamp')), cheap),
      part('lands', 'Lands', lands, landWant, fNear(lands, landWant, 5), namesWhere(X, function(r){ return !r.cmd && !r.basic && (r.jobs.lands || r.f.land); }),
        'Target from the curve and cheap ramp (rule of thumb).' + (sm ? ' In test games, land drops or cheap ramp through turn 3: ' + pc(sm.t3) + '.' : ''))
    ];
    if(ci.length > 1){
      var src = sourcesOf(X), targets = S.sources || {};
      if(!Object.keys(targets).length){ try{ targets = sourceTargets(spells.map(function(r){ return r.c; }), lands); }catch(e){ targets = {}; } }
      var okCols = ci.filter(function(col){ return (src[col] || 0) >= (targets[col] || 0) - 1; });
      effParts.push(part('colours', 'Coloured sources', okCols.length, ci.length, okCols.length / ci.length * 0.95, [],
        ci.map(function(col){ return col + ': ' + (src[col] || 0) + ' of ' + (targets[col] || 0); }).join(', ') + ' lands.'));
    } else effParts.push(part('colours', 'Coloured sources', ci.length, ci.length, 1, [], ci.length ? 'One colour: every coloured land makes it.' : 'Colourless.', 0));
    effParts.push(part('fastMana', 'Fast mana', fast.length, tgt('fastMana'), fUp(fast.length, tgt('fastMana')), fast,
      tgt('fastMana') ? 'Free or 1-mana rocks that make 2 or more, and rituals.' : 'Not expected at bracket ' + b + ', so not scored.', tgt('fastMana') ? null : 0));
    // ---- interaction
    var removal = namesWhere(X, function(r){ return r.jobs.removal; });
    var remHave = r1(X.rows.reduce(function(s, r){ return s + (!r.basic && !r.missing && r.jobs.removal ? (r.f.remW || 1) : 0); }, 0));
    var wipes = namesWhere(X, function(r){ return r.jobs.wipes; });
    var counters = namesWhere(X, function(r){ return r.f.counter; });
    var prot = namesWhere(X, function(r){ return r.jobs.protection; });
    var interRows = X.rows.filter(function(r){ return !r.basic && !r.missing && !r.f.land && (r.jobs.removal || r.jobs.wipes || r.jobs.protection || r.f.counter); });
    var inst = interRows.filter(function(r){ return r.f.instant; }).map(function(r){ return r.n; });
    var share = interRows.length ? inst.length / interRows.length : 0;
    var blue = ci.indexOf('U') >= 0;
    var inter = [
      part('removal', 'Targeted removal', remHave, tgt('removal'), fUp(remHave, tgt('removal')), removal,
        'Pings of 1 or 2 damage, answers to players only and colour-hosers count half.'),
      window.NO_WIPES ? part('wipes', 'Board wipes', wipes.length, 0, 1, wipes, 'This copy leaves board wipes out, so none are scored.', 0)
      : X.goWide ? part('wipes', 'Board wipes', wipes.length, 0, 1, wipes, 'This deck wins with a wide board (' + X.goWide + '), so board wipes of its own are not scored. One that spares your creatures can still help.', 0)
        : part('wipes', 'Board wipes', wipes.length, tgt('wipes'), fUp(wipes.length, tgt('wipes')), wipes),
      part('counterspells', 'Counterspells', counters.length, tgt('counterspells'), fUp(counters.length, tgt('counterspells')), counters,
        blue ? '' : 'Blue has most counterspells and this deck is not blue, so not scored.', blue && tgt('counterspells') ? null : 0),
      part('protection', 'Protection', prot.length, tgt('protection'), fUp(prot.length, tgt('protection')), prot),
      part('instantShare', 'Instant speed', Math.round(share * 100) / 100, tgt('instantShare'), fUp(share, tgt('instantShare')), inst,
        inst.length + ' of ' + interRows.length + ' interaction cards work at instant speed.')
    ];
    // The answer grid: each of creature, artifact, enchantment and planeswalker answered by two or more cards
    // (one card counts half). It weighs 30% of the pillar, the rest 70%, as the deck score's Interaction always did.
    var AR = {}; (E.answers().rows || []).forEach(function(r){ AR[r.k] = r; });
    var covN = ANS_PERM.reduce(function(t, k){ var n = AR[k] ? AR[k].n : 0; return t + (n >= 2 ? 1 : n === 1 ? 0.5 : 0); }, 0);
    var thin = ANS_PERM.filter(function(k){ return !AR[k] || AR[k].n < 2; });
    var iw = inter.reduce(function(t, x){ return t + (x.weight > 0 ? x.weight : 0); }, 0);
    inter.push(part('answers', 'Answers to every kind', covN, 4, covN / 4, [],
      thin.length ? 'Fewer than two answers to: ' + thin.map(function(k){ return k + 's'; }).join(', ') + '. One answer counts half.' : 'Two or more answers each to creatures, artifacts, enchantments and planeswalkers.', iw * 3 / 7));
    // ---- win conditions (Tom, 2026-10-22: a part of the deck score, so a swap never trades a way to win away unseen)
    var fin = namesWhere(X, function(r){ return r.jobs.wincon; });
    var threats = namesWhere(X, function(r){ return !r.cmd && !r.jobs.wincon && r.f.threat; });
    var finHave = fin.length + threats.length / 2;
    var cl = comboList();
    var comboCards = uniq([].concat.apply([], cl.map(function(o){ return o.cards; })));
    var cmdR = X.rows.filter(function(r){ return r.cmd; });
    var cmdWhy = cmdThreat(X);
    var wt = sm ? sm.winTurn : null, wantT = tgt('winTurn');
    var WR = winRoutes(X, cl, cmdWhy);
    // Finishers the deck's own plans feed: payoffs of a live plan, or pieces of a combo.
    var planFin = X.rows.filter(function(r){ return !r.basic && !r.missing && (r.jobs.wincon || r.f.threat) &&
      (X.themes.some(function(h){ return h.active && h.v >= 0.2 && h.payRows.indexOf(r) >= 0; }) || comboCards.some(function(n){ return sameName(n, r.n) || sameName(r.n, n); })); });
    var planFinHave = planFin.reduce(function(t, r){ return t + (r.jobs.wincon ? 1 : 0.5); }, 0);
    planFin = planFin.map(function(r){ return r.n; });
    var wins = [
      part('ways', 'Ways to win', r1(WR.ways), tgt('ways'), fUp(WR.ways, tgt('ways')), [],
        WR.list.length ? WR.list.map(function(w){ return w.label + ' ' + w.n + (w.k === 'cmd' ? '' : ' (' + pc(w.p) + ')'); }).join(', ') + '. Each way counts as the chance to draw one of its cards by turn 8 (a combo, all its pieces); the commander counts 1.' : 'No way to end the game found.'),
      part('finishers', 'Finishers', finHave, tgt('finishers'), fUp(finHave, tgt('finishers')), fin.concat(threats),
        'Drain, overruns, scaling damage, extra combats, alternate wins.' + (threats.length ? ' Big evasive or trampling creatures count half: ' + threats.length + '.' : '')),
      part('planFin', 'Finishers the plan feeds', planFinHave, tgt('finishers'), fUp(planFinHave, tgt('finishers')), planFin,
        'Finishers that are payoffs of the deck\'s own plan or pieces of a combo, so the rest of the deck builds toward them.'),
      part('combos', 'Combos in the deck', cl.length, tgt('combos'), fUp(cl.length, tgt('combos')), comboCards,
        tgt('combos') ? (cl.length ? cl.slice(0, 3).map(function(o){ return o.cards.join(' + '); }).join('; ') : 'Commander Spellbook finds none.') : 'Not expected at bracket ' + b + ', so not scored.', tgt('combos') ? null : 0),
      part('commander', 'Commander as a threat', cmdWhy ? 1 : 0, 1, cmdWhy ? 0.95 : 0.35, cmdWhy ? cmdR.map(function(r){ return r.n; }) : [], cmdWhy || 'The commander does not win games by itself here.'),
      part('winTurn', 'Goldfish win turn', wt || (sm ? '15+' : null), wantT, sm ? (wt ? fDown(wt, wantT, 2) : 0.15) : 0.5, [],
        sm ? 'Median turn a test game with no opponents wins, from 800 shuffles (estimate).' : 'The test games could not run for this deck.', sm ? null : 0)
    ];
    var P = {
      consistency:pillarOf('consistency', cons, raiseTip),
      efficiency:pillarOf('efficiency', effParts, raiseTip),
      interaction:pillarOf('interaction', inter, raiseTip),
      wincons:pillarOf('wincons', wins, raiseTip)
    };
    P.ready = true;
    P.bracket = b;
    P.winTurn = wt;
    P.note = 'Brewing Station\'s own estimate from the cards\' rules text, scored against bracket ' + b + ' targets. Not an official rating.' + (X.ok ? '' : ' ' + X.why);
    PIL = { key:key, v:P };
    return P;
  }catch(e){
    var z = function(){ return { score:0, verdict:'Could not work this out.', parts:[], raise:[] }; };
    return { consistency:z(), efficiency:z(), interaction:z(), wincons:z(), note:'Could not score the deck: ' + e.message };
  }
};
function raiseTip(p){
  var n = Math.max(1, Math.ceil((typeof p.want === 'number' ? p.want : 0) - (typeof p.have === 'number' ? p.have : 0)));
  switch(p.key){
    case 'draw': return 'Add about ' + n + ' more card draw; cards that draw every turn count most.';
    case 'tutor': return 'Add ' + words(n, 'tutor') + ' to find your best cards.';
    case 'selection': return 'Add ' + words(n, 'card') + ' that scry, loot or look at the top of the deck.';
    case 'recursion': return 'Add a way to get cards back from the graveyard.';
    case 'avgMv': return 'Swap expensive spells for cheaper ones to bring the average mana value toward ' + p.want + ' (now ' + p.have + ').';
    case 'ramp': return 'Add ' + words(n, 'more ramp piece') + '.';
    case 'cheapRamp': return 'Swap slow ramp for ramp that costs 2 mana or less.';
    case 'lands': return 'Play about ' + p.want + ' lands (now ' + p.have + ').';
    case 'colours': return 'Add lands that make the colours you are short on: ' + p.note;
    case 'fastMana': return 'Fast mana (free or 1-mana rocks) would speed the deck up.';
    case 'removal': return 'Add ' + words(n, 'more removal spell') + ', cheap and instant speed if you can.';
    case 'wipes': return 'Add ' + words(n, 'board wipe') + '.';
    case 'counterspells': return 'Add ' + words(n, 'counterspell') + '.';
    case 'protection': return 'Add ' + n + ' more protection for your key creature (hexproof, indestructible, redirects).';
    case 'instantShare': return 'Swap sorcery-speed answers for instants or abilities you can use on any turn.';
    case 'finishers': return 'Add ' + words(n, 'card') + ' that ends the game once your board is set.';
    case 'ways': return 'Add a second card to a way to win that rests on one card, or a finisher that wins a different way.';
    case 'planFin': return 'Pick finishers your plan feeds, so the rest of the deck builds toward them.';
    case 'combos': return 'A combo would give the deck a sudden win; see One card away on the Synergy page.';
    case 'commander': return 'Pick cards that turn the commander into a threat.';
    case 'winTurn': return 'Faster threats or more cheap ramp would win sooner.';
    case 'answers': return 'Add removal that hits the kinds of permanent you have fewer than two answers to.';
  }
  return '';
}

/* ============ values used by upgrades and downgrades ============ */
// How many of the deck's cards a card works with, read off the deck's live themes.
// A card in the deck is not counted against itself. Each theme adds at most 12.
function potential(c, X, inside){
  var n = 0;
  X.themes.forEach(function(h){
    if(!h.active) return;
    var e = enOf(h.t, c), p = payOf(h.t, c), k = 0;
    if(e) k += h.payRows.length - (inside && p ? 1 : 0);
    if(p) k += h.enRows.length - (inside && e ? 1 : 0);
    n += Math.min(12, Math.max(0, k));
  });
  return n;
}
function synB(n){ return 0.4 * (1 - Math.exp(-n / 8)); }
function comboNameSet(){ var s = {}; comboList().forEach(function(o){ o.cards.forEach(function(n){ s[lc(n)] = 1; s[front(n)] = 1; }); }); return s; }
// EDHREC's page for this commander lists the card (any of its numbers).
function listedOn(c){ var s = (c && c.stats) || {}; return !!((s.base && s.base.pd) || s.theme || s.bracket || s.exp); }
// The middle score of the deck's nonland cards that EDHREC does list.
var MID = { key:'', v:0.3 };
function midScore(X){
  if(MID.key === X.key) return MID.v;
  var v = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.missing && r.c && !isLand(r.c) && listedOn(r.c); })
    .map(function(r){ return safeScore(r.c); }).sort(function(a, b){ return a - b; });
  MID = { key:X.key, v:v.length ? v[Math.floor(v.length / 2)] : 0.3 };
  return MID.v;
}
function valueOf(c, X, inside, cset){
  var links = potential(c, X, inside), base = safeScore(c);
  // A card in the deck that EDHREC's page does not list (Torbran in Krenko) is unknown, not weak:
  // it is valued like the deck's middle card, so it is not the first one offered as a cut.
  if(inside && !listedOn(c)) base = Math.max(base, midScore(X));
  var v = base + synB(links) + (inside && cset && (cset[lc(c.n)] || cset[front(c.n)]) ? 0.3 : 0) + cmdEngineBonus(c, X);
  return { v:v, links:links };
}
// A card that repeats the commander's own tap ability (copies it, untaps the commander, gives it
// haste: Rings of Brighthearth, Illusionist's Bracers, Patriar's Seal in Krenko) is there for the
// commander, whatever else it links to, so it is worth more than its link count says.
function cmdEngineBonus(c, X){
  var h = X.themes.filter(function(x){ return x.active && x.t.k === 'untap'; })[0];
  if(!h || !h.enRows.some(function(r){ return r.cmd; })) return 0;
  return payOf(h.t, c) ? 0.25 : 0;
}
function limFor(tb){
  var cur = bk();
  if(tb === cur) return gcLim();
  if(tb > cur) return Math.max(gcLim(), BRACKETS[tb].gc);
  return BRACKETS[tb].gc;
}
// Does card c (with features f) do job `role`?
function doesJob(role, c, f){
  if(role === 'lands') return isLand(c) && !isBasic(c);
  if(isLand(c)) return false;
  switch(role){
    case 'ramp': return f.ramp;
    case 'tutor': return f.tutor;
    case 'draw': return !!f.R.draw || !!f.impulse;
    case 'removal': return f.removal;
    case 'wipes': return f.wipe;
    case 'protection': return f.protection;
    case 'wincon': return f.fin;
    case 'synergy': return synergyLike(c, f);
  }
  return true;
}
// The job a swap must keep. A noncreature card filed under Synergy whose text plainly
// does a staple job (Ruby Medallion is ramp) keeps that job, unless he set the job
// himself. Creatures stay Synergy: a Goblin lord that also cuts costs is there as a Goblin.
var STAPLE_ORDER = ['ramp', 'draw', 'removal', 'wipes', 'protection', 'tutor', 'wincon'];
function jobFor(r){
  if(r.role !== 'synergy' || fixOf(r.n) || /\bCreature\b/.test(r.c.type || '')) return r.role;
  for(var i = 0; i < STAPLE_ORDER.length; i++) if(r.jobs[STAPLE_ORDER[i]]) return STAPLE_ORDER[i];
  return 'synergy';
}
// Quality inside a job: repeatable draw beats a cantrip, hard removal beats a ping.
function qual(job, f){
  if(job === 'draw') return 0.15 * ((f.drawW || 0.5) - 0.5);
  if(job === 'removal') return 0.15 * ((f.remW || 0.5) - 0.5);
  return 0;
}
// Swapping a mana rock or land fetcher keeps a real mana ability.
function keepsMana(outF, inF, job){ return job !== 'ramp' || !outF.mana || inF.mana; }
function edhBit(c){
  var s = (c && c.stats) || {}, b = s.base && s.base.pd ? s.base : s.theme && s.theme.pd ? s.theme : s.exp && s.exp.pd ? s.exp : null;
  return b ? b.inc : null;
}
function rejected(n){ return (S.rejects || []).some(function(x){ return sameName(x.inn, n) || sameName(n, x.inn); }); }
function nearBreaks(n, tb){
  return nearList().some(function(o){ return o.missing && (sameName(o.missing, n) || sameName(n, o.missing)) && breaksAt(o, tb); });
}
// The missing piece of a combo that is infinite or breaks bracket tb (every near combo, not only the listed ones).
function nearBad(n, tb){
  return nearAllList().some(function(o){ return o.missing && (sameName(o.missing, n) || sameName(n, o.missing)) && (o.inf || breaksAt(o, tb)); });
}
// Where he already keeps a card: 'side' (his side deck), 'maybe' (Considering) or ''.
function ownedIn(n){
  var B = S.boards || {};
  function inB(l){ return (l || []).some(function(x){ return sameName(x.n, n) || sameName(n, x.n); }); }
  return inB(B.side) ? 'side' : inB(B.maybe) ? 'maybe' : '';
}
// How card c works with the commander in a live plan: 2 through a plan of its own (Patriar's Seal
// untaps Krenko, Rings of Brighthearth copies his ability), 1 only by sharing a creature type, 0 not.
function cmdLinked(c, X, self){
  var k = 0;
  X.themes.forEach(function(h){
    if(!h.active || k === 2) return;
    var e = enOf(h.t, c), p = payOf(h.t, c);
    if((e && h.payRows.some(function(r){ return r.cmd && r.n !== self; })) || (p && h.enRows.some(function(r){ return r.cmd && r.n !== self; }))) k = Math.max(k, h.t.tribe ? 1 : 2);
  });
  return k;
}
// A card that only makes mana once (a spell, or "sacrifice ~: add") does not replace a permanent mana source.
function oneShotMana(c, f){ return f.spell || /sacrifice ~[^:]*: add/.test(tx(c)); }
// A synergy card is replaced only by another synergy card: a creature (unless it is a tutor or a
// plain mana creature), or a noncreature card with no staple job of its own.
function synergyLike(c, f){
  if(isLand(c) || f.tutor) return false;
  if(/\bCreature\b/.test(c.type || '')) return !(f.ramp && f.mana && !f.fin);
  return !(f.ramp || f.drawW >= 1 || f.removal || f.wipe || f.protection);
}
// Colour fixing does nothing in a one-colour deck (Tom, 2026-10-21: "stop recommending command sphere in a mono
// color deck"): lands whose point is making any colour, and rocks of 3 or more whose mana is any colour. A cheap
// rock such as Arcane Signet is still a rock, so it stays.
var FIXTXT = /add (?:one mana|two mana|three mana|x mana)? ?of any (?:one )?colou?r|any colou?r in your commander's colou?r identity|any colou?r that a land|any type that a land|lands you control (?:tap|are) [^.]*any colou?r|add one mana of any of [^.]*colou?rs/;
function fixOnly(c){
  var o = tx(c);
  if(!FIXTXT.test(o)) return false;
  if(isLand(c)) return true;
  return (c.mv || 0) >= 3 && /\b(?:Artifact|Enchantment)\b/.test(c.type || '') && !/\bCreature\b/.test(c.type || '');
}
E.fixOnly = function(c){ try{ return fixOnly(c); }catch(e){ return false; } };
// Permanent fast mana in the deck now, and how much more bracket tb allows.
function fastRoom(X, tb){ return BRACKETS[tb].fm - X.gcs.filter(function(n){ return isFastGC({ n:n }); }).length; }
function candidatePool(X, tb){
  var noFast = fastRoom(X, tb || bk()) <= 0;
  var p = S.pool || [], seen = {};
  p.forEach(function(c){ seen[lc(c.n)] = 1; });
  // Staples (staples.json) that are not on this commander's EDHREC page join the pool.
  var extra = STAP.cards.filter(function(c){ return !seen[lc(c.n)]; });
  var mono = (S.ci || []).length <= 1;
  return p.concat(extra).filter(function(c){ return !inX(X, c.n) && !(noFast && isFastGC(c)) && okAdd(c) && !rejected(c.n) && !(mono && fixOnly(c)); });
}
/* ---------- staples: build/staples.json, curated from the sources it names ----------
   Loaded once; the cards come from Scryfall through the page's card cache (sfCollection).
   Each card carries c.staple = { job, note, src, rank, colour, v }, v standing in for its EDHREC score. */
var STAP = { p:null, data:null, cards:[], by:{} };
E.loadStaples = function(){
  if(STAP.p) return STAP.p;
  STAP.p = fetch('staples.json').then(function(r){ if(!r.ok) throw new Error('staples ' + r.status); return r.json(); }).then(function(d){
    STAP.data = d;
    var list = [];
    Object.keys(d.staples || {}).forEach(function(col){
      (d.staples[col] || []).forEach(function(x, i){ list.push({ n:x.name, meta:{ job:x.job, note:x.note || '', src:x.source || '', rank:i, colour:col, gc:!!x.gameChanger } }); });
    });
    if(typeof sfCollection !== 'function') return STAP;
    return sfCollection(list.map(function(x){ return { n:x.n }; })).then(function(res){
      list.forEach(function(x){
        var c = res.cards[x.n.toLowerCase()]; if(!c) return;
        var k = lc(c.n);
        if(STAP.by[k]) return;
        c = Object.assign({}, c, { staple:Object.assign({ v:clamp(0.3 - x.meta.rank * 0.006, 0.12, 0.3) }, x.meta) });
        STAP.by[k] = c; STAP.by[front(c.n)] = c; STAP.cards.push(c);
      });
      return STAP;
    });
  }).catch(function(e){ STAP.err = e.message; return STAP; });
  return STAP.p;
};
E.staplesReady = function(){ return !!(STAP.data && STAP.cards.length); };
function stapleOf(n){ return STAP.by[lc(n)] || STAP.by[front(n)] || null; }

/* ============ ENGINE.upgrades ============ */
E.upgrades = swapMemo('up', function(opts){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var cur = bk(), tb = clamp(+((opts && opts.bracket) || cur) || cur, 1, 5), lim = limFor(tb);
    var gcNow = X.gcs.length, room = Math.max(0, lim - gcNow), cset = comboNameSet(), TN = tasteNo();
    var push = tb > cur;
    // A piece of a combo the deck already runs (Zealous Conscripts with Kiki-Jiki) is a way to win,
    // so an upgrade never takes it out; only a combo the target bracket forbids is fair game (Downgrades).
    var keep = {};
    comboList().forEach(function(o){ if(breaksAt(o, tb)) return; o.cards.forEach(function(n){ keep[lc(n)] = 1; keep[front(n)] = 1; }); });
    Object.keys(pinsNow()).forEach(function(k){ keep[k] = 1; keep[front(k)] = 1; });
    // Engine pieces (Claude's plan engines, pins, combo pieces, cards that repeat or need the commander) are never cut for an upgrade.
    var ES = engineSet(X);
    Object.keys(ES).forEach(function(k){ keep[k] = 1; });
    var outs = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.must && !r.missing && !keep[lc(r.n)] && !keep[front(r.n)]; })
      .map(function(r){ var vv = valueOf(r.c, X, true, cset); return { r:r, v:vv.v, links:vv.links, job:jobFor(r) }; })
      .sort(function(a, b){ return a.v - b.v; });
    var ins = candidatePool(X, tb).filter(function(c){
      var f = feats(c);
      if(tb <= 4 && (f.mld || (c.roles && c.roles.mld)) && !(tb === cur && hs().mld)) return false;
      // Below bracket 4, never the missing piece of an infinite combo or one the bracket forbids.
      if(tb <= 3 && nearBad(c.n, tb)) return false;
      return true;
    }).map(function(c){
      var f = feats(c), vv = valueOf(c, X, false), own = ownedIn(c.n);
      var bonus = push ? (isGc(c) ? 0.25 : 0) + (f.fast ? 0.15 : 0) + (f.tutorAny ? 0.15 : 0) : 0;
      // A card he already owns (side deck, Considering) goes first when it is about as good.
      if(own) bonus += 0.05;
      if(TN[lc(c.n)]) bonus -= 0.15;   // he turned it down before, in some deck
      return { c:c, f:f, v:vv.v + bonus, links:vv.links, gc:isGc(c), own:own };
    });
    var extrasIn = X.rows.filter(function(r){ return r.f.extra; }).length;
    var cand = [];
    outs.forEach(function(o){
      var list = [], oCmd = cmdLinked(o.r.c, X, o.r.n);
      ins.forEach(function(i){
        if(!doesJob(o.job, i.c, i.f) || !keepsMana(o.r.f, i.f, o.job)) return;
        if(!isLand(i.c) && i.c.mv > (o.r.c.mv || 0) + 1) return;
        // Chained extra turns are out below bracket 4: at most one extra-turn card.
        if(tb <= 3 && i.f.extra && (extrasIn >= 1 || i.f.extraRep)) return;
        // A card that works with the commander is not replaced by one that works with it less: a card
        // in one of the commander's own plans (Patriar's Seal untaps Krenko) only by another such card.
        if(oCmd && cmdLinked(i.c, X) < oCmd) return;
        // A mana rock that stays is not replaced by mana that comes once (Lotus Petal), unless pushing up for fast mana.
        if(o.job === 'ramp' && o.r.f.mana && !oneShotMana(o.r.c, o.r.f) && oneShotMana(i.c, i.f) && !(push && i.f.fast)) return;
        var g = (i.v + qual(o.job, i.f)) - (o.v + qual(o.job, o.r.f)); if(g < 0) return;
        list.push({ o:o, i:i, g:g });
      });
      list.sort(function(a, b){ return b.g - a.g; });
      cand = cand.concat(list.slice(0, 6));
    });
    cand.sort(function(a, b){ return b.g - a.g; });
    // Swaps don't happen in isolation (Tom, 2026-10-10): the card numbers only pick which swaps to try;
    // each is then judged by the whole deck's score before and after, and the list ranks by that.
    // Pushing up a bracket is for power (Game Changers, fast mana, tutors), which the deck score does not
    // measure: those swaps stay when the deck score holds, and come first.
    var nTry = 0, tried = [];
    var power = function(p){ return push && ((p.i.gc && !p.o.r.gc) || p.i.f.fast || p.i.f.tutorAny); };
    cand.forEach(function(p){
      if(nTry >= UP_TRY) return;
      nTry++;
      p.sd = E.scoreDelta(p.o.r.n, p.i.c);
      if(!p.sd) return;
      // A way to win is never traded for something else (Tom, 2026-10-22): a swap that lowers Win conditions is not an upgrade.
      if(p.sd.parts && p.sd.parts.win < -0.005) return;
      p.pw = power(p);
      if(p.sd.d >= E.STEP || (p.pw && p.sd.d > -E.STEP)) tried.push(p);
    });
    tried.sort(function(a, b){ return (b.pw ? 1 : 0) - (a.pw ? 1 : 0) || b.sd.d - a.sd.d || b.g - a.g; });
    var usedO = {}, usedI = {}, added = 0, fastLeft = fastRoom(X, tb), out = [];
    tried.forEach(function(p){
      if(out.length >= 20 || usedO[p.o.r.n] || usedI[p.i.c.n]) return;
      // Only additions are counted against the limit, so any subset of these swaps stays legal.
      if(isFastGC(p.i.c) && fastLeft <= 0) return;
      if(p.i.gc && !p.o.r.gc){ if(added >= room) return; added++; }
      if(isFastGC(p.i.c)) fastLeft--;
      usedO[p.o.r.n] = 1; usedI[p.i.c.n] = 1;
      out.push({ out:p.o.r.n, inn:p.i.c, role:p.o.job, gain:r2(p.g), sd:p.sd, pw:!!p.pw, why:upWhy(p, lim, gcNow + added, tb, cur), outCard:p.o.r.c, own:p.i.own || '' });
    });
    var note = out.length ? '' : 'The cards tried come from EDHREC\'s page for ' + short() + ' and the staples list.';
    if(lim !== Infinity && gcNow > lim) note += (note ? ' ' : '') + 'The deck already has ' + gcNow + ' Game Changers, over the limit of ' + lim + ', so none are added.';
    return withNote(out, note);
  }catch(e){ return withNote([], 'Could not find upgrades: ' + e.message); }
});
var UP_TRY = 200, DOWN_TRY = 3;   // most swaps judged by the deck score in Upgrades, and replacements tried per cut in Downgrades
// Upgrades and downgrades are worked out once per deck picture and settings: each takes a second or so.
var SWC = {};
function swapKey(kind, opts){
  var X = ctx();
  return [kind, (opts && opts.bracket) || '', X.key, bk(), gcLim(), JSON.stringify(S.rejects || []), Object.keys(pinsNow()).sort().join(','),
    comboList().length, STAP.cards.length, (S.pool || []).length, (S.plan && S.plan.at) || '', JSON.stringify(S.trapOff || {}), Object.keys(tasteNo()).length].join('|');
}
function swapMemo(kind, fn){
  return function(opts){
    var k; try{ k = swapKey(kind, opts); }catch(e){ return fn(opts); }
    if(SWC[k]) return SWC[k];
    if(Object.keys(SWC).length > 40) SWC = {};
    return (SWC[k] = fn(opts));
  };
}
// The worked-out list when it is ready, or null: the page shows a loading line first.
E.swapsReady = function(kind, opts){ try{ return SWC[swapKey(kind, opts)] || null; }catch(e){ return null; } };
// "Deck score 7.8 → 7.9, mostly synergy 8.7 → 8.9."
function sdLine(sd){ return 'Deck score ' + E.scorePair(sd.from, sd.to) + (sd.part ? ', mostly ' + sd.part.label.toLowerCase() + ' ' + E.scorePair(sd.part.from, sd.part.to) : '') + '.'; }
function upWhy(p, lim, gcAfter, tb, cur){
  var o = p.o, i = p.i, bits = [];
  bits.push((ROLE_NAMES[o.job] || 'Same job') + ', the same job as the card it replaces.');
  if(p.sd) bits.push(sdLine(p.sd));
  var a = edhBit(i.c), b = edhBit(o.r.c);
  if(a != null && b != null) bits.push('EDHREC: in ' + pc(a) + ' of ' + short() + ' decks, against ' + pc(b) + '.');
  else if(a != null) bits.push('EDHREC: in ' + pc(a) + ' of ' + short() + ' decks; the card it replaces is not on that page.');
  if(i.links > o.links) bits.push('Works with ' + i.links + ' of your cards, against ' + o.links + '.');
  if(i.gc) bits.push(o.r.gc ? 'Game Changer for Game Changer.' : 'Game Changer: ' + gcAfter + ' of ' + (lim === Infinity ? 'no limit' : lim) + ' at bracket ' + tb + '.');
  if(tb > cur && (i.f.fast || i.f.tutorAny)) bits.push(i.f.fast ? 'Fast mana for bracket ' + tb + '.' : 'Finds any card, for bracket ' + tb + '.');
  if(i.c.mv < (o.r.c.mv || 0)) bits.push('Costs ' + ((o.r.c.mv || 0) - i.c.mv) + ' less.');
  return bits.join(' ');
}

/* ============ ENGINE.downgrades ============ */
E.downgrades = swapMemo('down', function(opts){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var cur = bk(), tb = +((opts && opts.bracket) || cur - 1);
    if(!(tb >= 1)) return withNote([], 'There is no bracket below 1.');
    if(tb >= cur) return withNote([], 'Pick a bracket lower than ' + cur + ' to power the deck down.');
    var lim = BRACKETS[tb].gc, cset = comboNameSet();
    var all = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.must && !r.missing; });
    var rows = all.filter(function(r){ return !r.f.land; });
    var val = {}; all.forEach(function(r){ val[r.n] = valueOf(r.c, X, true, cset); });
    var outs = [], taken = {};
    function mark(r, pri, why){ if(taken[r.n]) return; taken[r.n] = 1; outs.push({ r:r, pri:pri, why:why, v:val[r.n].v }); }
    // 1. Game Changers over the target limit, strongest first (lands such as Gaea's Cradle too).
    var gcs = all.filter(function(r){ return r.gc; }).sort(function(a, b){ return val[b.n].v - val[a.n].v; });
    var gcCount = X.gcs.length;
    // Permanent fast mana the target bracket has no room for goes before the rest.
    var fastOver = -fastRoom(X, tb);
    gcs.forEach(function(r){ if(fastOver > 0 && isFastGC(r)){ mark(r, 5, 'Permanent fast mana: bracket ' + tb + ' allows ' + (BRACKETS[tb].fm || 'none') + '.'); gcCount--; fastOver--; } });
    gcs.forEach(function(r){ if(!taken[r.n] && gcCount > lim){ mark(r, 5, 'Game Changer: bracket ' + tb + ' allows ' + (lim === 0 ? 'none' : lim) + '.'); gcCount--; } });
    // 2. Tutors are not cut for being tutors: Wizards took tutor limits out of every bracket (Oct 2025).
    // 3. Combos that break the target bracket: cut the weakest piece that is not the commander.
    comboList().forEach(function(o){
      if(!breaksAt(o, tb)) return;
      var pcs = o.cards.map(rowOf).filter(function(r){ return r && !r.cmd && !r.must && !r.basic; });
      if(pcs.some(function(r){ return taken[r.n]; })) return;
      // The piece whose loss costs the deck score least goes.
      var cutScore = {}; pcs.forEach(function(r){ var sc = E.scoreWith([{ out:r.n }]); cutScore[r.n] = sc ? sc.raw : 0; });
      pcs.sort(function(a, b){ return cutScore[b.n] - cutScore[a.n] || (val[a.n] ? val[a.n].v : 0) - (val[b.n] ? val[b.n].v : 0); });
      if(pcs[0] && val[pcs[0].n]) mark(pcs[0], 3, 'Breaks a combo not allowed at bracket ' + tb + ': ' + o.cards.join(' + ') + ' (' + o.result + ').');
    });
    // 4. Fast mana, extra turns and land destruction.
    rows.forEach(function(r){
      if(tb <= 2 && r.f.fast && !/^sol ring$/i.test(r.n)) mark(r, 3, 'Fast mana: bracket ' + tb + ' decks ramp fairly.');
      if(r.f.mld && tb <= 4) mark(r, 3, 'Mass land destruction: not allowed at bracket ' + tb + '.');
    });
    // More than one extra turn is out at brackets 1 to 3; a single one is fine. One that comes back
    // goes, and when there are several, all but the weakest.
    var ext = rows.filter(function(r){ return r.f.extra; }).sort(function(a, b){ return val[a.n].v - val[b.n].v; });
    if(tb <= 3) ext.forEach(function(r, k){
      if(r.f.extraRep) mark(r, 3, 'Extra turns that come back again: bracket ' + tb + ' allows no more than one.');
      else if(k > 0) mark(r, 3, 'More than one extra-turn card: bracket ' + tb + ' allows no more than one.');
    });
    // 5. Then the strongest cards, at most 6, each for a clearly weaker card. Engine pieces stay.
    var ES = engineSet(X);
    rows.filter(function(r){ return !taken[r.n] && !ES[lc(r.n)] && !ES[front(r.n)]; }).sort(function(a, b){ return val[b.n].v - val[a.n].v; }).slice(0, 12)
      .forEach(function(r){ outs.push({ r:r, pri:0, why:'One of the strongest cards in the deck.', v:val[r.n].v }); });
    var pool = candidatePool(X).filter(function(c){
      var f = feats(c);
      if(isGc(c) || f.tutorAny || f.mld || f.extra || (c.roles && (c.roles.mld || c.roles.extra))) return false;
      if(tb <= 2 && f.fast) return false;
      // Never the missing piece of an infinite combo, or of one the target bracket forbids.
      if(nearBad(c.n, tb)) return false;
      return true;
    }).map(function(c){ var own = ownedIn(c.n); return { c:c, f:feats(c), v:valueOf(c, X, false).v, own:own }; });
    var usedI = {}, list = [], stuck = [], zero = [];
    outs.sort(function(a, b){ return b.pri - a.pri || b.v - a.v; });
    outs.forEach(function(o){
      if(list.length >= 20) return;
      var role = jobFor(o.r), mv = o.r.c.mv || 0;
      // A tutor leaving is replaced by card draw, which finds cards more slowly.
      var job = role === 'tutor' ? 'draw' : role;
      var fits = [];
      pool.forEach(function(i){
        if(usedI[i.c.n]) return;
        if(!doesJob(job, i.c, i.f) || !keepsMana(o.r.f, i.f, job)) return;
        if(role === 'tutor' && i.f.tutor) return;
        if(job === 'ramp' && o.r.f.fast){ if(i.c.mv < 2 || i.c.mv > 3) return; }
        else if(Math.abs(i.c.mv - mv) > 1) return;
        var iv = i.v + qual(job, i.f);
        if(o.pri === 0 && iv > o.v + qual(job, o.r.f) - 0.1) return;
        // A card he already owns (side deck, Considering) is tried first when it fits.
        fits.push({ i:i, iv:iv, rank:iv + (i.own ? 0.05 : 0) });
      });
      if(!fits.length && job === 'lands' && o.pri > 0){
        // No fair nonbasic land: a basic land of the deck's main colour does the job.
        var col = (S.ci || [])[0], bn = col ? BASICS[col] : 'Wastes';
        fits.push({ i:{ c:{ n:bn, type:'Basic Land — ' + bn, o:'', cost:'', mv:0, ci:[], prod:[col || 'C'], legal:'legal', kw:[], basic:true, stats:{} }, f:{}, v:0.05 }, iv:0.05, rank:0.05 });
      }
      if(!fits.length){ if(o.pri > 0) stuck.push(o.r.n); return; }
      // The weaker card that keeps the deck score highest, out of the few that fit best.
      fits.sort(function(a, b){ return b.rank - a.rank; });
      var pick = null;
      fits.slice(0, DOWN_TRY).forEach(function(f){ f.sd = E.scoreDelta(o.r.n, f.i.c); if(!pick || (f.sd && (!pick.sd || f.sd.d > pick.sd.d + 0.005))) pick = f; });
      var best = pick.i;
      var item = { out:o.r.n, inn:best.c, role:role, gain:r2(o.v + qual(job, o.r.f) - pick.iv), pri:o.pri, own:best.own || '', sd:pick.sd || null,
        why:o.why + ' ' + best.c.n + (job === role ? ' does the same job (' + (ROLE_NAMES[job] || job) + ').' : ' draws cards instead.') + (pick.sd ? ' ' + sdLine(pick.sd) : ''), outCard:o.r.c };
      if(o.pri === 0){ zero.push({ item:item, best:best }); return; }
      if(!best.c.basic) usedI[best.c.n] = 1;
      list.push(item);
    });
    // The strongest cards: the 6 whose swap costs the deck score least.
    zero.sort(function(a, b){ return (b.item.sd ? b.item.sd.d : -9) - (a.item.sd ? a.item.sd.d : -9); });
    zero.forEach(function(z){ if(list.length >= 20 || list.filter(function(p){ return !p.pri; }).length >= 6) return; if(!z.best.c.basic && usedI[z.best.c.n]) return; if(!z.best.c.basic) usedI[z.best.c.n] = 1; list.push(z.item); });
    var gcLeft = X.gcs.length - list.filter(function(p){ var r = rowOf(p.out); return r && r.gc; }).length;
    var note = [];
    if(stuck.length) note.push('No fair card for the same job in the pool for: ' + stuck.join(', ') + '. Cut these by hand.');
    if(gcLeft > lim) note.push('After these swaps the deck still has ' + gcLeft + ' Game Changers; bracket ' + tb + ' allows ' + lim + '.');
    return withNote(list, note.join(' '));
  }catch(e){ return withNote([], 'Could not find downgrades: ' + e.message); }
});

/* ============ ENGINE.recommend ============
   Cards for this deck from internet data alone, no AI (Tom, 2026-11-17: "a set of recommended cards based on existing
   internet data without affecting our Claude convos ... based on synergy, inclusion, and alignment with our stated game
   plan"). Each card not in the deck, legal and in colours gets three parts, each 0 to 1:
   synergy (EDHREC synergy with this commander, +50% or more is full), inclusion (share of this commander's EDHREC decks),
   plan (works with the deck's active plans by rules text: the strongest plan full, another active plan 0.6).
   The mark is 40% synergy, 30% inclusion, 30% plan. */
E.recommend = function(max){
  if(!has()) return withNote([], 'No deck is open.');
  var X = ctx(); if(!X.ok) return withNote([], X.why);
  var plans = X.themes.filter(function(h){ return h.active; }), out = [];
  (S.pool || []).forEach(function(c){
    if(!c || isLand(c) || inX(X, c.n) || !okAdd(c)) return;
    var b = (c.stats && c.stats.base) || {}, inc = b.pd ? b.nd / b.pd : 0, syn = b.pd ? Math.max(0, b.syn || 0) : 0;
    var plan = 0, planName = '';
    for(var i = 0; i < plans.length; i++){
      var t = plans[i].t; if(enOf(t, c) || payOf(t, c)){ var v = i === 0 ? 1 : 0.6; if(v > plan){ plan = v; planName = t.label; } }
    }
    if(!inc && !syn && !plan) return;
    var sN = Math.min(1, syn / 0.5), mark = 0.4 * sN + 0.3 * inc + 0.3 * plan;
    out.push({ n:c.n, c:c, mark:r2(mark), syn:r2(syn), inc:r2(inc), plan:plan, planName:planName, own:ownedIn(c.n) });
  });
  out.sort(function(a, b){ return b.mark - a.mark || b.inc - a.inc; });
  out = out.slice(0, max || 60);
  return withNote(out, out.length ? (plans.length ? '' : 'No plan is active for this deck yet, so plan fit counts for nothing.') : 'Nothing in the card pool for this commander is missing from the deck.');
};
/* ============ ENGINE.interesting ============ */
E.interesting = async function(){
  try{
    if(!has()) return withNote([], 'No deck is open.');
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var out = [], seen = {}, count = {};
    // The tile's numbers come from EDHREC's main page for this commander only. A card that is only on
    // a theme or no-budget page shows no share, instead of that page's share read as all decks.
    function stat(c){ var b = (c.stats && c.stats.base) || {}; return { inc:b.pd ? b.nd / b.pd : 0, syn:b.pd ? b.syn || 0 : 0 }; }
    function push(c, kind, why, cap){
      if(!c || seen[lc(c.n)] || inX(X, c.n) || (count[kind] || 0) >= cap) return;
      if(!okAdd(c)) return;
      seen[lc(c.n)] = 1; count[kind] = (count[kind] || 0) + 1;
      var s = stat(c);
      out.push({ n:c.n, c:c, kind:kind, why:why, inc:r2(s.inc), syn:r2(s.syn), own:ownedIn(c.n) });
    }
    // One card from a combo.
    var cb = await E.combos().catch(function(){ return null; });
    ((cb && cb.near) || []).forEach(function(o){
      var others = o.cards.filter(function(n){ return !(sameName(n, o.missing) || sameName(o.missing, n)); });
      push(o.c, 'combo', 'Completes a combo with ' + others.join(' and ') + ': ' + o.result + '.' + (o.breaks ? ' Too strong for bracket ' + bk() + '.' : ''), 6);
    });
    var base = S.base && S.base.cards ? S.base.cards : [];
    // EDHREC's High Synergy list first, then the pool by synergy.
    var synList = base.filter(function(x){ return x.list === 'High Synergy Cards'; }).map(function(x){ return pcard(x.n); })
      .concat((S.pool || []).filter(function(c){ return c.stats && c.stats.base && c.stats.base.syn >= 0.3; })
        .sort(function(a, b){ return b.stats.base.syn - a.stats.base.syn; }));
    synList.forEach(function(c){ if(!c) return; var s = stat(c); push(c, 'synergy', s.inc ? 'EDHREC: synergy +' + pc(s.syn) + ' with ' + short() + ', in ' + pc(s.inc) + ' of its decks.' : 'On EDHREC\'s High Synergy list for ' + short() + '.', 10); });
    // Hidden gems: few decks play them, but most of that play comes from this commander.
    // (EDHREC synergy is this commander's share minus other decks' share, so it can
    // never beat the inclusion: a gem keeps synergy at 60% or more of its inclusion.)
    (S.pool || []).filter(function(c){ var b = c.stats && c.stats.base; if(!b || !b.pd) return false; var inc = b.nd / b.pd; return inc <= 0.3 && b.syn >= 0.1 && b.syn >= 0.6 * inc; })
      .sort(function(a, b){ return b.stats.base.syn - a.stats.base.syn; })
      .forEach(function(c){ var s = stat(c); push(c, 'gem', 'Only ' + pc(s.inc) + ' of ' + short() + ' decks play it, but other decks almost never do (synergy +' + pc(s.syn) + ').', 8); });
    // EDHREC's New Cards list.
    var fresh = base.filter(function(x){ return x.list === 'New Cards'; });
    var need = fresh.filter(function(x){ return !pcard(x.n); }).map(function(x){ return { id:x.id, n:x.n }; });
    var got = {};
    if(need.length){ try{ got = (await sfCollection(need)).cards; }catch(e){} }
    fresh.forEach(function(x){
      var c = pcard(x.n) || got[x.id] || got[lc(x.n)];
      push(c, 'new', 'New card on EDHREC: in ' + pc(x.pd ? x.nd / x.pd : 0) + ' of recent ' + short() + ' decks.', 8);
    });
    // Fits the strongest theme by rules text.
    var top = X.themes.filter(function(h){ return h.active; })[0];
    if(top){
      (S.pool || []).filter(function(c){ return !isLand(c) && (enOf(top.t, c) || payOf(top.t, c)); })
        .map(function(c){ return { c:c, v:valueOf(c, X, false).v, p:payOf(top.t, c) }; })
        .sort(function(a, b){ return b.v - a.v; })
        .forEach(function(x){
          push(x.c, 'theme', x.p ? 'Rewards your ' + top.t.label.toLowerCase() + ': ' + words(top.enRows.length, 'card') + ' in the deck feed it.'
            : 'Feeds your ' + top.t.label.toLowerCase() + ': ' + words(top.payRows.length, 'card') + ' in the deck reward it.', 10);
        });
    }
    // Cards he already owns (side deck, Considering) first within each kind: they cost nothing.
    out.forEach(function(x, i){ x.i = i; });
    out.sort(function(a, b){ return a.kind === b.kind ? ((b.own ? 1 : 0) - (a.own ? 1 : 0)) || a.i - b.i : a.i - b.i; });
    out.forEach(function(x){ delete x.i; });
    return withNote(out, out.length ? '' : 'Nothing new turned up in the pool for this deck.');
  }catch(e){ return withNote([], 'Could not look for interesting cards: ' + e.message); }
};

/* ============ ENGINE.edhrec ============
   What EDHREC's commander page shows, in its own list order and titles.
   Paths (checked live 29 Sep 2026): /commanders/<slug>, /commanders/<slug>/<theme>,
   /commanders/<slug>/<bracket page>, /commanders/<slug>/<bracket page>/<theme>
   (theme after bracket; the other order is 403), and the same under /average-decks/.
   The average deck JSON carries deck.cards = {Type:[[name, count]]}. */
// EDHREC answers some filters (a theme at a bracket with no decks) with an empty page: that is no page.
async function edhPage(path){ try{ var p = await edh(path); return p && p.cards && p.cards.length ? p : null; }catch(e){ return null; } }
async function avgDeck(path){
  // Kept 90 days; one older than a day is used now and fetched again in the background.
  var key = 'avg:' + path, e = null;
  try{ e = typeof cacheEntry === 'function' ? await cacheEntry(key) : null; }catch(x){ e = null; }
  if(e && e.v){ if(!fresh1(e)) refreshLater(key, function(){ return avgFetch(path); }); return e.v; }
  return avgFetch(path);
}
async function avgFetch(path){
  var key = 'avg:' + path;
  try{
    var r = await fetch((typeof EDH === 'string' ? EDH : 'https://json.edhrec.com/pages') + path + '.json', { headers:{ 'Accept':'application/json' } });
    if(!r.ok) return null;
    var j = await r.json();
    if(!j || j.redirect || !j.deck || !j.deck.cards) return null;
    var cards = [];
    Object.keys(j.deck.cards).forEach(function(t){ (j.deck.cards[t] || []).forEach(function(x){ cards.push([x[0], x[1] || 1]); }); });
    var v = { header:j.header || '', cards:cards };
    try{ await cachePut(key, v); }catch(e){}
    return v;
  }catch(e){ return null; }
}
function isBasicName(n){ return /^(?:snow-covered )?(?:plains|island|swamp|mountain|forest)$|^wastes$/i.test(n); }
E.edhrec = async function(opts){
  opts = opts || {};
  var out = { url:'', header:'', decks:0, rank:null, salt:null, themes:[], lists:[], average:null, note:'', theme:opts.theme || '', bracket:opts.bracket || null, budget:opts.budget || '',
    bracketCounts:null, budgetCounts:null, combos:[], similar:[] };
  try{
    if(!has()){ out.note = 'No deck is open.'; return out; }
    var slugs = S.slug ? [S.slug] : edhSlugs(), slug = slugs[0], base = null, notes = [];
    for(var i = 0; i < slugs.length && !base; i++){ base = await edhPage('/commanders/' + slugs[i]); if(base) slug = slugs[i]; }
    if(!base && S.base) base = S.base;
    if(!base){ out.note = 'EDHREC has no page for ' + S.cmd.n + (S.partner ? ' and ' + S.partner.n : '') + '.'; return out; }
    var th = opts.theme || '', br = opts.bracket && BRACKETS[opts.bracket] ? BRACKETS[opts.bracket] : null;
    // Budget: EDHREC's cheaper and pricier decks for this commander, after the bracket and theme.
    var bud = opts.budget === 'budget' || opts.budget === 'expensive' ? opts.budget : '';
    var root = '/commanders/' + slug, path = root + (br ? '/' + br.page : '') + (th ? '/' + th : '') + (bud ? '/' + bud : '');
    var page = path === root ? base : await edhPage(path);
    if(!page && bud){ notes.push('EDHREC has no ' + bud + ' page for this filter, so this shows decks at every price.'); bud = ''; path = root + (br ? '/' + br.page : '') + (th ? '/' + th : ''); page = path === root ? base : await edhPage(path); }
    if(!page && br && th){ notes.push('EDHREC has no ' + th + ' page for bracket ' + opts.bracket + ', so this shows every ' + th + ' deck.'); path = root + '/' + th; page = await edhPage(path); br = null; }
    if(!page && th){ notes.push('EDHREC has no ' + th + ' page for ' + short() + ', so this shows all its decks.'); path = root + (br ? '/' + br.page : ''); page = path === root ? base : await edhPage(path); th = ''; }
    if(!page && br){ notes.push('EDHREC has no bracket ' + opts.bracket + ' page for ' + short() + ', so this shows all its decks.'); path = root; page = base; br = null; }
    out.url = 'https://edhrec.com' + path;
    out.bracketCounts = base.bc || null; out.budgetCounts = base.bud || null;
    out.combos = (base.combos || []).slice(0, 12); out.similar = (base.similar || []).slice(0, 8);
    out.header = page.header || base.header || '';
    out.decks = page.decks || 0; out.rank = base.rank != null ? base.rank : null; out.salt = base.salt != null ? r2(base.salt) : null;
    out.themes = ((page.tags && page.tags.length ? page.tags : base.tags) || []).map(function(t){ return { slug:t.slug, value:t.value, count:t.count }; });
    // Lists in EDHREC's order, cards in its order.
    var lists = [], byTitle = {}, DX = ctx();
    (page.cards || []).forEach(function(x){
      var L = byTitle[x.list]; if(!L){ L = byTitle[x.list] = { title:x.list, cards:[] }; lists.push(L); }
      L.cards.push({ n:x.n, id:x.id, inc:r2(x.pd ? x.nd / x.pd : 0), syn:r2(x.syn || 0), inDeck:inX(DX, x.n) });
    });
    // Average deck.
    var apath = '/average-decks/' + slug + (br ? '/' + br.page : '') + (th ? '/' + th : '') + (bud ? '/' + bud : '');
    var avg = await avgDeck(apath);
    var average = null;
    if(avg){
      var incOf = {}; (page.cards || []).forEach(function(x){ incOf[lc(x.n)] = x.pd ? x.nd / x.pd : 0; });
      var avgNames = {}, avgBasics = 0, missing = [];
      avg.cards.forEach(function(x){
        if(isBasicName(x[0])){ avgBasics += x[1]; return; }
        avgNames[lc(x[0])] = 1; avgNames[front(x[0])] = 1;
        if(!inX(DX, x[0])){ var pcx = pcard(x[0]); missing.push({ n:x[0], inc:r2(incOf[lc(x[0])] != null ? incOf[lc(x[0])] : edhBit(pcx) || 0) }); }
      });
      missing.sort(function(a, b){ return b.inc - a.inc; });
      var X = ctx(), extra = [], myBasics = 0;
      X.rows.forEach(function(r){
        if(r.cmd) return;
        if(r.basic){ myBasics += r.q; return; }
        if(!avgNames[lc(r.n)] && !avgNames[front(r.n)]) extra.push(r.n);
      });
      average = { url:'https://edhrec.com' + apath, header:avg.header, missing:missing, extra:extra, basics:{ avg:avgBasics, you:myBasics } };
    } else notes.push('EDHREC\'s average deck did not load.');
    // Card objects so every tile has a picture: the pool first, then Scryfall.
    var want = [];
    lists.forEach(function(L){ L.cards.forEach(function(x){ if(!pcard(x.n)) want.push({ id:x.id, n:x.n }); }); });
    if(average) average.missing.forEach(function(x){ if(!pcard(x.n)) want.push({ n:x.n }); });
    var got = {};
    if(want.length){
      var seenW = {}; want = want.filter(function(x){ var k = lc(x.n); if(seenW[k]) return false; seenW[k] = 1; return true; });
      try{ got = (await sfCollection(want)).cards; }catch(e){ notes.push('Scryfall did not answer, so some cards have no picture.'); }
    }
    function cardFor(x){ return pcard(x.n) || (x.id && got[x.id]) || got[lc(x.n)] || null; }
    lists.forEach(function(L){ L.cards.forEach(function(x){ x.c = cardFor(x); delete x.id; }); });
    if(average) average.missing.forEach(function(x){ x.c = cardFor(x); });
    out.lists = lists; out.average = average;
    out.theme = th; out.bracket = br ? +opts.bracket : null; out.budget = bud;
    out.note = notes.join(' ');
    return out;
  }catch(e){ out.note = 'EDHREC could not be read: ' + e.message; return out; }
};

/* ============ money ============ */
var FXR = null;
try{ FXR = JSON.parse(localStorage.getItem('forge.fx') || 'null'); }catch(e){ FXR = null; }
var FXP = null;
// Pesos per US dollar, cached 3 days (the Card Scanner's two sources, same sanity check).
E.rate = function(){
  if(FXR && FXR.rate && Date.now() - FXR.at < 3 * DAY_MS) return Promise.resolve(FXR.rate);
  if(FXP) return FXP;
  FXP = (async function(){
    var sources = [
      ['https://open.er-api.com/v6/latest/USD', function(j){ return j.rates && j.rates.PHP; }],
      ['https://api.frankfurter.app/latest?from=USD&to=PHP', function(j){ return j.rates && j.rates.PHP; }]
    ];
    for(var i = 0; i < sources.length; i++){
      try{
        var r = await fetch(sources[i][0]);
        if(!r.ok) continue;
        var v = +sources[i][1](await r.json());
        if(v > 20 && v < 200){
          FXR = { rate:v, at:Date.now() };
          try{ localStorage.setItem('forge.fx', JSON.stringify(FXR)); }catch(e){}
          return v;
        }
      }catch(e){}
    }
    return FXR ? FXR.rate : null;
  })();
  FXP.then(function(){ FXP = null; }, function(){ FXP = null; });
  return FXP;
};
// "₱1,240", or "" when the price or the rate is unknown. Uses the last known rate.
E.php = function(usd){
  if(usd == null || usd === '' || isNaN(usd)) return '';
  var r = FXR && FXR.rate;
  if(!r){ E.rate(); return ''; }
  var p = usd * r;
  if(!p) return '₱0';
  if(p < 10) return '₱' + p.toFixed(p < 1 ? 2 : 1);
  return '₱' + Math.round(p).toLocaleString('en-US');
};
function usdOf(c){ return c && typeof c.usd === 'number' && !isNaN(c.usd) ? c.usd : null; }
// Deck price: every copy of every nonbasic card, commander included.
E.price = function(){
  try{
    var X = ctx(), sum = 0, known = 0, unknown = [], each = [];
    X.rows.forEach(function(r){
      if(r.basic) return;
      var u = usdOf(r.c);
      if(u == null && r.cmd) u = usdOf(S.cmd && sameName(S.cmd.n, r.n) ? S.cmd : S.partner);
      if(u == null){ unknown.push(r.n); return; }
      sum += u * r.q; known++; each.push({ n:r.n, usd:u });
    });
    each.sort(function(a, b){ return b.usd - a.usd; });
    return { usd:known ? r2(sum) : null, php:known ? E.php(sum) : '', known:known, unknown:unknown, top:each.slice(0, 5),
      note:unknown.length ? words(unknown.length, 'card') + ' have no price yet.' : '' };
  }catch(e){ return { usd:null, php:'', known:0, unknown:[], top:[], note:'Could not price the deck: ' + e.message }; }
};

/* ============ ENGINE.guides: deckbuilding guidelines ============
   Each guideline is checked against the open deck and names the source it came from, so new videos
   and guides Tom feeds in add or tune guidelines here, not new screens. Numbers a source gives are
   named as that source's; every other line is Brewing Station's own rule of thumb and says so.
   E.guides()            -> [{ n, key, title, src, status:'fix'|'watch'|'good'|'habit', line, cards, fix, canFix }]
   E.guideDelta(out, in) -> what one swap does to the counted numbers (the swap menu and the toast use it)
   E.guideFix(key)       -> up to 5 swaps that move that guideline the right way, each with a reason
   Everything is counted per card (gBits), so a whole deck, a swap and a fix all read the same numbers.
   A guideline he marked "fine for this deck" (S.trapOff, the name kept so his marks survive) shows as good, marked off. */
var GSRC = { cz767:{ t:'The Command Zone 767', url:'https://youtu.be/K5UGydfRKBw' },
  'edhrec-top-2y':{ t:'EDHREC top cards, past 2 years', url:'https://edhrec.com/top/year' },
  cz658:{ t:'The Command Zone 658: deckbuilding template', url:'https://edhrec.com/articles/the-command-zone-commander-deckbuilding-template-for-the-new-era-the-command-zone-658-mtg-edh-magic-gathering/' } };
var SEEN_N = 25;   // cards seen by turn 8: 7 in the opening hand, 8 draws, 10 more from card draw (cz767)
// Chance of drawing at least k of K copies among SEEN_N cards from the 99 (hypergeometric).
function seeAtLeast(K, k){
  var N = 99, n = SEEN_N, p = 1, below = 0;
  if(K <= 0) return 0;
  for(var j = 0; j < n; j++) p *= (N - K - j) / (N - j);
  for(var i = 0; i < k; i++){ below += p; p = p * (K - i) * (n - i) / ((i + 1) * (N - K - n + i + 1)); }
  return clamp(1 - below, 0, 1);
}
// Effects where a second copy in play does nothing. Read off the rules text.
var ONE_OF = [
  { k:'fog', label:'Fogs', rx:/prevent all (?:combat )?damage that would be dealt this turn/, most:2, keep:'one', why:'You only want to cast one in a game: one fog in a deck, not five.' },
  { k:'gyLands', label:'Play lands from the graveyard', rx:/play lands? (?:cards? )?from your graveyard/, most:6, keep:'five', why:'Once one is out, a second does nothing.' },
  { k:'overrun', label:'Team pumps that end the game', rx:/creatures you control (?:gain trample and )?get \+(?:x|[2-9])\/\+(?:x|[2-9])[^.]*?until end of turn|creatures you control get \+[^.]*?and gain trample until end of turn/, most:6, keep:'five', why:'You cast one and win; the second sits in your hand.' },
  { k:'evasion', label:'Make the team unblockable or flying', rx:/creatures you control (?:can't be blocked|(?:have|gain) [^.]*?\b(?:flying|shadow)\b)|creatures can't block/, most:6, keep:'five', why:'Once your creatures cannot be blocked, a second one adds nothing.' },
  { k:'haste', label:'Give the team haste', rx:/(?:^|[.\n] ?)creatures you control (?:have|gain) haste/, most:6, keep:'five', why:'One haste enabler on the board is all you need.' }
];
var KEEP_O = /for each (?:other )?(?:creature|artifact|token|[a-z]+) you control|number of (?:creatures|artifacts|tokens|[a-z]+s) you control|creatures you control get \+x\/\+x/;
var SAC_O = /sacrifice (?:a|an|another|any number of|x) (?:other )?(?:creature|artifact|token|[a-z]+)s?[^.:"]*?:|whenever (?:a|another|one or more) (?:other )?(?:nontoken )?(?:creatures?|artifacts?|[a-z]+s?) you control (?:dies|die|is put into)|whenever you sacrifice/;
var NARROW_O = /exile (?:all cards from )?target (?:player|opponent)'s graveyard|exile (?:all|each opponent's) graveyards?|exile (?:up to \w+ )?target cards? from (?:a|an opponent's) graveyard|cards in graveyards can't|if a card (?:or token )?would be put into an opponent's graveyard|can't be sacrificed|players can't (?:search|cast spells from)|creatures entering (?:the battlefield )?don't cause/;
var AE_REM = /(?:destroy|exile) (?:up to one )?target (?:artifact|enchantment|noncreature|nonland|permanent)|(?:destroy|exile) target [^.]*?\b(?:artifact|enchantment)\b|counter target (?:noncreature |artifact |enchantment )?spell/;
function basicDemand(o){
  var m = o.match(/search your library for (?:up to )?(a|an|one|two|three|x)? ?basic lands? cards?/);
  if(!m) return 0;
  return { two:2, three:3, x:2 }[m[1]] || 1;
}
function isBasicN(n){ return /^(?:snow-covered )?(?:plains|island|swamp|mountain|forest)$|^wastes$/i.test(n || ''); }
// A row for a card that is not in the deck yet, read the way ctx() reads deck rows.
function mkRow(c){
  var r = { n:c.n, q:1, c:c, role:'', cmd:false, basic:isBasicN(c.n) || (c.type ? isBasic(c) : false), must:false, d:null, missing:false };
  r.f = r.basic ? { land:true, en:{}, pay:{}, drawW:0, rec:0 } : feats(c); r.jobs = r.basic ? { lands:1 } : jobsOf(r);
  return r;
}
// What the deck's plan is, worked out once per deck picture.
var GK = { key:'', v:null };
function gCtx(X){
  if(GK.key === X.key) return GK.v;
  var cmdR = X.rows.filter(function(r){ return r.cmd; });
  var act = X.themes.filter(function(h){ return h.active; });
  var top = act.slice().sort(function(a, z){ return (z.cmd ? 1 : 0) - (a.cmd ? 1 : 0) || z.rank - a.rank; })[0] || null;
  var tribeRx = null;
  if(top && top.t.tribe){
    // A tribe's payoffs reward having the type (lords, "for each Goblin"), not every card that names it:
    // Goblin Matron searches for one and rewards nothing.
    var tw = '(?:' + rxEsc(lc(top.t.tribe)) + '|' + rxEsc(lc(top.t.label)) + ')';
    tribeRx = new RegExp('\\b' + tw + ' (?:creatures )?you control\\b|other ' + tw + ' (?:get|have)|for each (?:other )?' + tw + '|number of ' + tw + '|whenever (?:a|an|another|one or more) (?:other )?(?:nontoken )?' + tw + '\\b[^.]*?(?:enters?|attacks?|dies|deals)');
  }
  var K = { X:X, cmdR:cmdR, act:act, top:top, tribeRx:tribeRx,
    C:Math.max.apply(null, cmdR.map(function(r){ return r.c.mv || 0; }).concat([0])),
    cmdNames:cmdR.map(function(r){ return lc(r.n.split(',')[0]); }).filter(function(n){ return n.length >= 4; }) };
  GK = { key:X.key, v:K };
  return K;
}
// Every number the guidelines count, for one card. Counted with copies; the commander only for the
// keys in CMD_KEYS (his draw, his plan), never as a land, a spell or a cut.
var CMD_KEYS = { draw:1, feed:1, pay:1, keep:1, sac:1 };
function gBits(r, K){
  var b = {}, c = r.c, o = r.basic || r.missing ? '' : tx(c), mv = c.mv || 0, f = r.f || {}, j = r.jobs || {};
  if(r.missing) return b;
  if(r.basic){ b.land = 1; b.basic = 1; return b; }
  var land = f.land || j.lands;
  if(land){ b.land = 1; var dm = basicDemand(o); if(dm) b.fetch = dm; return b; }
  b.spell = 1;
  if(/\/\/.*\bLand\b/.test(c.type || '')) b.mdfc = 1;
  if(/\b(?:basic )?(?:plains|island|swamp|mountain|forest|land)cycling \{1\}/.test(o)) b.cyc = 1;
  var dm2 = basicDemand(o); if(dm2) b.fetch = dm2;
  if(j.ramp) b.rampAny = 1;
  if(j.removal || f.counter || j.protection) b.inter = 1;
  if((j.removal || f.counter) && mv <= 2) b.cheapAns = 1;
  if(j.draw && f.drawW >= 0.75){ b.draw = 1; if(mv <= 3) b.drawCheap = 1; }
  else if(j.draw && f.drawW > 0) b.cantrip = 1;
  // A card that makes itself cheaper (Blasphemous Act, Embercleave) is not a real 6-drop.
  if(mv >= 6 && !/~ costs \{\d+\} less|costs \{\d+\} less to cast for each|costs \{x\} less/.test(o)) b.high = 1;
  if(/\{X\}/.test(c.cost || '')) b.xs = 1;
  if((f.removal && f.remW < 1 && /if (?:it's|it is) (?:blue|black|red|green|white)|target (?:blue|black|red|green|white) /.test(o)) || NARROW_O.test(o)) b.narrow = 1;
  // Ramp that is in the deck to be ramp. A creature, or a card that rewards a live plan (Ashnod's
  // Altar, a goblin cost reducer), is there for something else and its cost is not the point.
  var planCard = K.act.some(function(h){ return payOf(h.t, c); });
  if(j.ramp && !/\bCreature\b/.test(c.type || '') && !planCard && !j.wincon && !j.draw){
    b.ramp = 1; if(mv >= 4) b.rampBig = 1;
    if(K.C >= 4 && K.C <= 7){ if(mv >= K.C - 1) b.rampLate = 1; else b.rampOn = 1; }
  }
  if(K.top){
    if(enOf(K.top.t, c)) b.feed = 1;
    if(payOf(K.top.t, c) && (!K.tribeRx || r.cmd || K.tribeRx.test(o))) b.pay = 1;
  }
  if(KEEP_O.test(o)) b.keep = 1;
  if(SAC_O.test(o)) b.sac = 1;
  if(/\bCreature\b/.test(c.type || '') && /\bwhen ~ enters\b|whenever (?:another )?(?:nontoken )?creature (?:you control )?enters/.test(o)) b.etb = 1;
  if(f.rec > 0 || payOf(THK.graveyard, c)) b.gy = 1;
  // Only cards whose own text needs the commander. Sharing his plan (a goblin in a Krenko deck) works without him.
  if(/\byour commander\b|commanders? you control|\bcommander creature/.test(o) || K.cmdNames.some(function(n){ return o.indexOf(n) >= 0; })) b.cmdDep = 1;
  if(j.removal && AE_REM.test(o)){ b.aeRem = 1; if(b.etb) b.aeRemEtb = 1; }
  ONE_OF.forEach(function(g){ if(g.rx.test(o)) b['one:' + g.k] = 1; });
  return b;
}
function gTotals(X, K){
  var T = {}, R = {};
  X.rows.forEach(function(r){
    var b = gBits(r, K);
    Object.keys(b).forEach(function(k){
      if(r.cmd && !CMD_KEYS[k]) return;
      T[k] = (T[k] || 0) + b[k] * r.q;
      if(!r.basic) (R[k] = R[k] || []).push(r);
    });
  });
  T.landish = (T.land || 0) + (T.mdfc || 0) + (T.cyc || 0);
  return { T:T, R:R };
}
function gRow(n, key, title, status, line, cards, fix){ return { n:n, key:key, title:title, src:'cz767', status:status, line:line, cards:cards || [], fix:fix || '' }; }
function rn(rows){ return (rows || []).map(function(r){ return r.n; }); }
E.guides = function(){
  try{
    var X = ctx();
    if(!X.ok) return withNote([], X.why || 'Card data is not loaded yet.');
    var P = E.pillars(), b = bk(), sm = sim(X), K = gCtx(X), G = gTotals(X, K), T = G.T, R = G.R, out = [];
    var v = function(k){ return T[k] || 0; };

    // 1. Effects that do not stack
    var hits = ONE_OF.map(function(g){ return { g:g, k:v('one:' + g.k), rows:R['one:' + g.k] || [] }; });
    var over = hits.filter(function(x){ return x.k > x.g.most; }).sort(function(a, z){ return z.k - a.k; }), worst = over[0];
    if(worst) out.push(gRow(1, 'redundant', 'Effects that do not stack: keep a few', 'fix',
      worst.g.label + ': ' + worst.k + ' cards. In a typical game you see about 25 cards, so you draw one ' + pc(seeAtLeast(worst.k, 1)) + ' of the time and two or more ' + pc(seeAtLeast(worst.k, 2)) + '. ' + worst.g.why +
        (over.length > 1 ? ' Also over: ' + over.slice(1).map(function(x){ return x.g.label.toLowerCase() + ' (' + x.k + ')'; }).join(', ') + '.' : ''),
      rn(worst.rows), 'Keep about ' + worst.g.keep + ' (five gives ' + pc(seeAtLeast(5, 1)) + ' to draw one and ' + pc(seeAtLeast(5, 2)) + ' to draw two) and spend the rest on card draw.'));
    else {
      var seen = hits.filter(function(x){ return x.k; });
      out.push(gRow(1, 'redundant', 'Effects that do not stack: keep a few', 'good',
        seen.length ? seen.map(function(x){ return x.g.label + ': ' + x.k; }).join(', ') + '. Under the line where two in hand gets likely.' : 'No fogs, team pumps, haste or evasion pieces stacked up.',
        rn([].concat.apply([], seen.map(function(x){ return x.rows; })))));
    }

    // 2. Build from one EDHREC theme
    var built = !S.mox && !S.src, themed = (S.themes && S.themes.length) || S.theme || lc(S.themeText).trim();
    out.push(built && !themed
      ? gRow(2, 'edhrec', 'Build from one EDHREC theme', 'watch', 'This deck was built from EDHREC\'s page for the whole commander, with no theme picked. That page mixes every way people build ' + short() + '.', [],
        'Pick one or two themes on Build step 2 and build again, so the cards come from one plan.')
      : gRow(2, 'edhrec', 'Build from one EDHREC theme', 'habit', built ? 'Built from the themes you picked, not the whole commander page.' : 'Brought in from ' + (S.mox ? 'Moxfield' : 'a list') + ', so how it was built is not on record.', [],
        'When you start from EDHREC, open a theme tag first, then question every card: does this fit my plan?'));

    // 3. A plan with two steps
    var cl = comboList(), finP = partOf(P.wincons, 'finishers');
    var longC = cl.filter(function(o){ return o.cards.length >= 3; }), shortC = cl.filter(function(o){ return o.cards.length < 3; });
    if(longC.length && !shortC.length && finP && finP.have < 2)
      out.push(gRow(3, 'steps', 'A plan with two steps', 'watch', 'The deck\'s wins are combos of three or more cards and it has ' + finP.have + ' other finishers. Three steps rarely all happen.', uniq([].concat.apply([], longC.map(function(o){ return o.cards; }))),
        'Make step one good on its own, and add finishers that win from a plain board.'));
    else out.push(gRow(3, 'steps', 'A plan with two steps', 'habit', 'A list cannot show this. Count the steps from an empty board to a win: two is good, three or more and it rarely happens, because each step can be answered.', [],
      'If step three is the only way the deck wins, make steps one and two strong enough to win on their own.'));

    // 4. One plan, not several
    var act = K.act.filter(function(h){ return h.v >= 0.35; }), strong = act.filter(function(h){ return h.v >= 0.7; });
    if(v('keep') >= 4 && v('sac') >= 4)
      out.push(gRow(4, 'toomuch', 'One plan, not several', 'watch', 'Pulling two ways: ' + words(v('keep'), 'card') + ' want a big board (they count what you control) and ' + words(v('sac'), 'card') + ' sacrifice it. Every sacrifice shrinks the counting cards. Craterhoof or Blood Artist, not both.',
        rn(R.keep).concat(rn(R.sac)), 'Decide how the deck wins, then move the other side out: count your board, or sacrifice it for value.'));
    else if(act.length >= 4 && !strong.length)
      out.push(gRow(4, 'toomuch', 'One plan, not several', 'watch', words(act.length, 'plan') + ' at once and none of them strong: ' + act.slice(0, 5).map(function(h){ return h.t.label; }).join(', ') + '. Each extra plan takes cards from the others.', [],
        'Pick the one or two plans that win, and cut the cards that only serve the rest.'));
    else out.push(gRow(4, 'toomuch', 'One plan, not several', 'good', act.length ? 'Plans: ' + act.slice(0, 3).map(function(h){ return h.t.label; }).join(', ') + (strong.length ? ', with ' + strong[0].t.label + ' strong.' : '.') : 'No competing plans found.', []));

    // 5. Survives one hate card
    var nonland = v('spell') || 1;
    var hate = [{ k:'etb', what:'Torpor Orb (creatures entering do nothing)' }, { k:'gy', what:'Rest in Peace (no graveyard)' }, { k:'cmdDep', what:'your commander being removed' }]
      .map(function(x){ x.n = v(x.k); x.share = x.n / nonland; return x; }).sort(function(a, z){ return z.share - a.share; });
    var hz = hate[0], aeOk = hz.k === 'etb' ? v('aeRem') - v('aeRemEtb') : v('aeRem');
    out.push(gRow(5, 'hyper', 'Survives one hate card', hz.share >= 0.4 ? 'fix' : hz.share >= 0.3 ? 'watch' : 'good',
      words(hz.n, 'card') + ' of your ' + nonland + ' spells (' + pc(hz.share) + ') stop working against ' + hz.what + '.' +
        (hz.k !== 'cmdDep' ? ' Answers to an artifact or enchantment: ' + aeOk + (aeOk < v('aeRem') ? ' (' + (v('aeRem') - aeOk) + ' more stop working too)' : '') + '.' : '') + (hz.share >= 0.3 ? ' Rule of thumb: past 30% is fragile.' : ''),
      rn(R[hz.k]), hz.share >= 0.3 ? 'Keep a few cards that work without it, and answers that the same hate card does not switch off.' : ''));
    out[out.length - 1].hate = hz.k;

    // 6. Cheap interaction
    var cr = v('cheapAns');
    out.push(gRow(6, 'early', 'Cheap interaction', cr <= 1 ? 'fix' : cr <= 3 ? 'watch' : 'good',
      words(cr, 'removal spell or counterspell', 'removal spells and counterspells') + ' at 2 mana or less. Removal held for when you are about to die comes too late; cheap answers slow the snowball early. Rule of thumb: 4 or more.',
      rn(R.cheapAns), cr <= 3 ? 'Swap an expensive answer for a 1 or 2 mana one.' : ''));

    // 7. Answers that hit anything
    var nr = v('narrow');
    out.push(gRow(7, 'everybase', 'Answers that hit anything', nr >= 6 ? 'fix' : nr >= 4 ? 'watch' : 'good',
      words(nr, 'card') + ' that only answer one kind of thing (graveyard hate, colour hosers, sacrifice stoppers). Rule of thumb: past 3, they cost you games where that thing never shows up.',
      rn(R.narrow), nr >= 4 ? 'Keep the ones for what your table plays every game. Swap the rest for answers that hit anything.' : ''));

    // 8. Swap like for like
    var snap = S.mox && S.mox.snap && S.mox.snap.main;
    var JOBK = [['land', 'lands'], ['ramp', 'ramp'], ['draw', 'card draw'], ['removal', 'removal'], ['wipes', 'board wipes'], ['protection', 'protection']];
    function jobCount(list){
      var c = {}, unk = 0;
      list.forEach(function(x){
        var card = pcard(x.n);
        if(!card && isBasicN(x.n)){ c.land = (c.land || 0) + (x.q || 1); return; }
        if(!card){ unk++; return; }
        var r = mkRow(card), bb = gBits(r, K);
        ['land', 'draw'].forEach(function(k){ if(bb[k]) c[k] = (c[k] || 0) + (x.q || 1); });
        ['ramp', 'removal', 'wipes', 'protection'].forEach(function(k){ if(r.jobs[k]) c[k] = (c[k] || 0) + (x.q || 1); });
      });
      return { c:c, unk:unk };
    }
    if(snap && snap.length){
      var was = jobCount(snap), now = jobCount((S.deck || []).map(function(d){ return { n:d.n, q:1 }; }));
      var moved = JOBK.filter(function(k){ return (now.c[k[0]] || 0) !== (was.c[k[0]] || 0); });
      var bad = moved.filter(function(k){ var d = (was.c[k[0]] || 0) - (now.c[k[0]] || 0); return d > 0 && (k[0] === 'land' || d >= 2); });
      out.push(moved.length
        ? gRow(8, 'drift', 'Swap like for like', bad.length ? 'watch' : 'good', 'Since the Moxfield copy: ' + moved.map(function(k){ return k[1] + ' ' + (was.c[k[0]] || 0) + ' to ' + (now.c[k[0]] || 0); }).join(', ') + '.' + (was.unk ? ' ' + words(was.unk, 'cut card') + ' could not be read.' : ''), [],
          bad.length ? 'Swap like for like: a ' + bad[0][1].replace(/s$/, '') + ' out, a ' + bad[0][1].replace(/s$/, '') + ' in.' : '')
        : gRow(8, 'drift', 'Swap like for like', 'good', 'Your changes since the Moxfield copy keep every job\'s count the same.', []));
    } else out.push(gRow(8, 'drift', 'Swap like for like', 'habit', 'Small swaps over months add up: a land here, a removal spell there, and the deck stops working.', [],
      'A removal spell out, a removal spell in. The swap menu shows what each swap does to these numbers.'));

    // 9. More feeders than payoffs
    if(K.top){
      var ne = v('feed'), np = v('pay'), t9 = K.top.t;
      var st9 = ne <= np ? 'fix' : (ne < np * 1.5 || ne < 15) ? 'watch' : 'good';
      out.push(gRow(9, 'enablers', 'More feeders than payoffs', st9,
        t9.label + ': ' + words(ne, 'card') + ' ' + (ne === 1 ? t9.enW : t9.enN) + ' and ' + words(np, 'card') + ' ' + (np === 1 ? t9.payW : t9.payN) + '. Payoffs do nothing until something feeds them; aim for 25 to 30 feeding cards.',
        st9 === 'good' ? [] : byStrength(R.feed || []).slice(0, 12), st9 === 'good' ? '' : 'Next swap: a payoff out, a card that ' + t9.enW + ' in.'));
    } else out.push(gRow(9, 'enablers', 'More feeders than payoffs', 'good', 'No plan found with both cards that feed it and cards that reward it.', []));

    // 10. Card draw: 12
    var na = v('draw'), ncheap = v('drawCheap');
    out.push(gRow(10, 'draw', 'Card draw: 12', na < 9 ? 'fix' : (na < 12 || ncheap < 3) ? 'watch' : 'good',
      words(na, 'card') + ' that give more cards than they cost; 12 is the aim. ' + ncheap + ' of them cost 3 or less, the ones that dig for a land on turns 3 to 5.' + (v('cantrip') ? ' ' + (v('cantrip') === 1 ? '1 card that draws only one does' : v('cantrip') + ' cards that draw only one do') + ' not count.' : ''),
      rn(R.draw), na < 12 ? 'Add ' + words(12 - na, 'draw spell') + ', cheap ones first.' : ncheap < 3 ? 'Swap an expensive draw engine for a 2 or 3 mana draw spell.' : ''));
    out[out.length - 1].src = ['cz767', 'cz658'];

    // 11. Ramp that lands the commander early
    var C = K.C, late = v('rampLate'), on = v('rampOn'), big = v('rampBig');
    var bigWhy = C >= 6 || v('xs') >= 3 || v('high') >= 6;
    if(C >= 4 && C <= 7 && late >= 3 && late > on)
      out.push(gRow(11, 'ramp', 'Ramp that lands the commander early', 'fix', short() + ' costs ' + C + '. ' + words(late, 'ramp card') + ' cost ' + (C - 1) + ' or more, so casting one does not get ' + short() + ' out a turn sooner. Only ' + on + ' cost ' + (C - 2) + ' or less.',
        rn(R.rampLate), 'Swap slow ramp for ' + (C - 2) + '-mana ramp: it lands the commander a turn early.'));
    else if(big >= 2 && !bigWhy)
      out.push(gRow(11, 'ramp', 'Ramp that lands the commander early', 'watch', words(big, 'ramp card') + ' cost 4 or more, and the deck has nothing big to ramp into (no expensive commander, few X spells, few 6-drops).',
        rn(R.rampBig), 'Put a 2-mana rock or a better spell in their place.'));
    else out.push(gRow(11, 'ramp', 'Ramp that lands the commander early', 'good', (C ? short() + ' costs ' + C + '. ' : '') + words(on || v('ramp'), 'ramp card') + (on ? ' get it out early' : ' in the deck') + (late ? ', ' + late + ' come later' : '') + '.', []));

    // 12. Five cards or fewer at 6+ mana
    var nh = v('high');
    out.push(gRow(12, 'curve', 'Five or fewer cards at 6+ mana', nh >= 8 ? 'fix' : nh >= 6 ? 'watch' : 'good',
      words(nh, 'card') + ' cost 6 or more; get that down to about five. Unspent mana is a turn played as if it were earlier.',
      rn(R.high), nh >= 6 ? 'Cut ' + (nh - 5) + ' of them, the weakest when it resolves, for cheaper cards that do the same job.' : ''));

    // 13. Lands: 38
    var landish = v('landish'), basics = v('basic'), demand = v('fetch');
    var lp = partOf(P.efficiency, 'lands');
    var landSt = b === 5 ? 'good' : landish < 36 ? 'fix' : landish < 38 ? 'watch' : 'good';
    var basicSt = demand >= 2 && basics < demand ? 'fix' : demand >= 2 && basics < demand * 2 ? 'watch' : 'good';
    var rk = { good:0, watch:1, fix:2 };
    out.push(gRow(13, 'lands', 'Lands: 38', rk[basicSt] > rk[landSt] ? basicSt : landSt,
      v('land') + ' lands' + (v('mdfc') || v('cyc') ? ' plus ' + (v('mdfc') ? words(v('mdfc'), 'spell that is also a land', 'spells that are also lands') : '') + (v('mdfc') && v('cyc') ? ' and ' : '') + (v('cyc') ? words(v('cyc'), 'one-mana landcycler') : '') + ' = ' + landish : '') +
        '. Start every deck at 38' + (b === 5 ? ', but bracket 5 does its own maths' : '') + '; the Efficiency score aims for ' + (lp ? lp.want : '?') + ' from your curve.' +
        (demand >= 2 ? ' ' + words(basics, 'basic') + ' for ' + ((R.fetch || []).length === 1 ? '1 card that fetches ' : (R.fetch || []).length + ' cards that fetch ') + demand + ' of them' + (basicSt !== 'good' ? ': late in the game they find nothing' : '') + '.' : ''),
      rn(R.mdfc).concat(rn(R.cyc)).concat(basicSt !== 'good' ? rn(R.fetch) : []),
      landSt !== 'good' ? 'Add ' + words(38 - landish, 'land') + ', or spells that are also lands. A missed land drop puts you a mana behind for the rest of the game.' : basicSt !== 'good' ? 'Swap a utility land for a basic.' : ''));
    out[out.length - 1].landsShort = landSt !== 'good';
    out[out.length - 1].src = ['cz767', 'cz658'];

    // 18 and 19: The Command Zone's template (658). Cards fill more than one job, so the totals pass 99.
    var rampWant = K.C >= 4 ? 12 : 10, nr18 = v('rampAny');
    out.push({ n:18, key:'ramp10', title:'Ramp: ' + rampWant, src:'cz658', status:nr18 < rampWant - 3 ? 'fix' : nr18 < rampWant ? 'watch' : 'good',
      line:words(nr18, 'card') + ' that ramp. The template asks for 10, and 12 when the commander costs 4 or more' + (C ? ' (' + short() + ' costs ' + C + ')' : '') + '.',
      cards:rn(R.rampAny), fix:nr18 < rampWant ? 'Add ' + words(rampWant - nr18, 'ramp card') + ', 2 mana or less first.' : '' });
    var ni = v('inter');
    out.push({ n:19, key:'inter12', title:'Targeted interaction: 12', src:'cz658', status:ni < 8 ? 'fix' : ni < 12 ? 'watch' : 'good',
      line:words(ni, 'card') + ' that remove, counter or protect one thing. The template asks for 12.',
      cards:rn(R.inter), fix:ni < 12 ? 'Add ' + words(12 - ni, 'answer') + ', cheap and instant speed first.' : '' });

    // 14 to 16: habits
    out.push(gRow(14, 'goldfish', 'Play it alone first', 'habit', 'Play the deck against nobody before buying cards. You spot too few lands, too little draw and a deck that stalls.' + (sm && sm.winTurn ? ' The test games here win on turn ' + sm.winTurn + ' on average.' : ''), [],
      'Deal test hands on Build step 5 and play five turns. Note what you wished you had drawn.'));
    var turnT = (BRACKETS[b] || {}).minNone ? 0 : (BRACKETS[b] || {}).turn;
    if(sm && sm.winTurn && turnT && sm.winTurn < turnT)
      out.push(gRow(15, 'table', 'Matches your table', 'watch', 'With nobody stopping it, the deck wins on turn ' + sm.winTurn + '. Wizards expects bracket ' + b + ' games to last about ' + turnT + ' turns.', [],
        'Ask the table before bringing it. Taking power out later rarely feels good, so stop adding it before here.'));
    else out.push(gRow(15, 'table', 'Matches your table', 'habit', 'A list cannot show your table. If your games end on turn 7 and this deck wins on turn 5, it is too strong for them.' + (sm && sm.winTurn ? ' Test games win on turn ' + sm.winTurn + ' here.' : ''), [],
      'Before each upgrade, ask whether your friends will still want to play against it.'));
    out.push(gRow(16, 'decks', 'A dozen decks you play', 'habit', 'Past about a dozen, decks sit unplayed and you forget what is in them.', [],
      'Take apart a deck you have not played in months. The list stays here, so it can come back.'));

    // 17. Staples for your colours (staples.json)
    var sr = stapleRead(X);
    if(sr){
      var shareS = sr.top ? sr.inDeck.length / sr.top : 1;
      out.push({ n:17, key:'staples', title:'Staples for your colours', src:sr.src, status:shareS >= 0.5 || !sr.missing.length ? 'good' : 'watch',
        line:'You run ' + sr.inDeck.length + ' of the ' + sr.top + ' most-played staples in ' + (S.ci && S.ci.length ? 'your colours' : 'colourless') + ' that fit this deck\'s bracket. Not in it yet: ' + sr.missing.slice(0, 8).map(function(c){ return c.n + ' (' + JOBW[c.staple.job] + ')'; }).join(', ') + (sr.missing.length > 8 ? ', and ' + (sr.missing.length - 8) + ' more' : '') + '.',
        cards:sr.missing.slice(0, 12).map(function(c){ return c.n; }), fix:'Open a card to swap it in; the swap menu shows what each trade does to the deck.' });
    }

    var off = S.trapOff || {};
    out.forEach(function(t){
      // Staple swaps are on again now that every fix is judged on the whole deck (fixPackage): one card at a time they cut engine pieces (Patriar's Seal for Storm-Kiln Artist).
      t.canFix = (t.status === 'fix' || t.status === 'watch') && !!FIXERS[t.key] && !FIXERS[t.key].off;
      if(off[t.key] && (t.status === 'fix' || t.status === 'watch')){ t.off = true; t.was = t.status; t.status = 'good'; t.canFix = false; }
    });
    return withNote(out, 'Each guideline names its source. Numbers the source gives are named; the rest are Brewing Station\'s own rules of thumb.');
  }catch(e){ return withNote([], 'Could not check the guidelines: ' + e.message); }
};
E.sources = function(){ var o = Object.assign({}, (STAP.data && STAP.data.sources) || {}); Object.keys(GSRC).forEach(function(k){ o[k] = GSRC[k]; }); return o; };

// Staple jobs as the engine's jobs, and in words.
var SJOB = { ramp:'ramp', draw:'draw', removal:'removal', counter:'removal', wipe:'wipes', protection:'protection', tutor:'tutor', recursion:'synergy', finisher:'wincon', utility:'synergy', land:'lands' };
var JOBW = { ramp:'ramp', draw:'card draw', removal:'removal', counter:'counterspell', wipe:'board wipe', protection:'protection', tutor:'tutor', recursion:'recursion', finisher:'finisher', utility:'utility', land:'land' };
// The top staples for the deck's colours: the first 10 of each colour it has, colourless and lands,
// and the multicolour ones it can play. Only ones the deck could take (legal, on colour, bracket).
function stapleRead(X){
  if(!STAP.data || !STAP.cards.length) return null;
  var ci = S.ci || [], picked = [], src = '';
  STAP.cards.forEach(function(c){
    var col = c.staple.colour;
    var mine = col === 'colorless' || col === 'lands' || (col.length === 1 && ci.indexOf(col) >= 0) || (col === 'multi' && (c.ci || []).every(function(x){ return ci.indexOf(x) >= 0; }));
    if(!mine || c.staple.rank >= 10) return;
    // A land that fixes colours (Command Tower, Exotic Orchard) does nothing a basic does not in one colour.
    if(ci.length <= 1 && isLand(c) && /any colou?r|commander's colou?r identity/.test(lc(c.o))) return;
    if(!inX(X, c.n) && !okAdd(c)) return;
    picked.push(c); if(!src) src = c.staple.src;
  });
  var inDeck = picked.filter(function(c){ return inX(X, c.n); }), missing = picked.filter(function(c){ return !inX(X, c.n) && !rejected(c.n); });
  missing.sort(function(a, z){ return a.staple.rank - z.staple.rank; });
  return { top:picked.length, inDeck:inDeck, missing:missing, src:STAP.data.stapleSource || src || 'staples' };
}

/* ---------- what one swap does to the counted numbers ---------- */
// [key, label, which way is better, aim]. Only numbers that changed are reported.
var GD = [
  ['cheapAns', 'Answers at 2 mana or less', 1, '4 or more'],
  ['draw', 'Card draw', 1, '12'],
  ['rampAny', 'Ramp', 1, '10 to 12'],
  ['inter', 'Targeted interaction', 1, '12'],
  ['landish', 'Lands', 1, '38'],
  ['high', 'Cards at 6+ mana', -1, '5 or fewer'],
  ['narrow', 'Answers to one thing only', -1, '3 or fewer'],
  ['rampLate', 'Ramp too slow for the commander', -1, ''],
  ['feed', 'Cards that feed the plan', 1, '25 to 30']
];
E.guideDelta = function(outName, inCard){
  try{
    var X = ctx(); if(!X.ok) return [];
    var K = gCtx(X), T = gTotals(X, K).T, d = {};
    function add(b, s){ Object.keys(b).forEach(function(k){ d[k] = (d[k] || 0) + s * b[k]; }); var l = (b.land || 0) + (b.mdfc || 0) + (b.cyc || 0); if(l) d.landish = (d.landish || 0) + s * l; }
    var o = outName ? rowOf(outName) : null;
    if(o && !o.cmd) add(gBits(o, K), -1);
    if(inCard) add(gBits(mkRow(inCard), K), 1);
    var res = [];
    GD.forEach(function(g){
      var dv = d[g[0]] || 0; if(!dv) return;
      if(g[0] === 'feed' && !K.top) return;
      var a = T[g[0]] || 0;
      // The plan's feeders only matter once the count is under the 25 to 30 aim.
      if(g[0] === 'feed' && a >= 25 && a + dv >= 25) return;
      res.push({ key:g[0], label:g[0] === 'feed' ? K.top.t.label + ' feeders' : g[0] === 'landish' && bk() === 5 ? 'Lands' : g[1], from:a, to:a + dv, better:dv * g[2] > 0, aim:g[0] === 'landish' && bk() === 5 ? '' : g[3] });
    });
    ONE_OF.forEach(function(g){
      var dv = d['one:' + g.k] || 0, a = T['one:' + g.k] || 0;
      if(dv && (a + dv > g.most || a > g.most)) res.push({ key:'one:' + g.k, label:g.label, from:a, to:a + dv, better:dv < 0, aim:g.most + ' or fewer' });
    });
    return res;
  }catch(e){ return []; }
};

/* ---------- swaps that move one guideline the right way ---------- */
// Cuts come first (weakest for the deck first, never the commander, a must-include, a combo piece the
// deck runs, or a card counted by a guideline that needs it); each cut is paired with the best card
// in the pool for the job. Like for like where the guideline allows it.
function protectedNames(X){ return engineSet(X); }
// The deck's engine: combo pieces, cards that repeat or untap the commander's own ability (Patriar's
// Seal and Rings of Brighthearth in Krenko, cmdEngineBonus) and cards whose text needs the commander.
// A Fix never offers one as a cut, and the swap menu never calls cutting one an upgrade.
/* A (Tom, 2026-10-21): Claude's plan map, saved per deck in S.plan by the Synergy tab:
   { at, key, plans:[{ name, how }], cards:{ name:{ plan, part } }, pairs:[{ a, b, why }] }, part one of engine, payoff,
   enabler, support, none. Read here against the rows of this deck; names the deck no longer has drop out. */
function planMap(X){
  var P = S.plan; if(!P || !P.cards) return null;
  var byN = {}; X.rows.forEach(function(r){ byN[lc(r.n)] = r; byN[front(r.n)] = r; });
  var rowOf2 = function(n){ return byN[lc(n)] || byN[front(n)] || null; };
  var plans = (P.plans || []).map(function(pl){ return { name:pl.name, how:pl.how || '', rows:[] }; }), pi = {};
  plans.forEach(function(pl){ pi[lc(pl.name)] = pl; });
  var cards = {};
  Object.keys(P.cards).forEach(function(n){ var r = rowOf2(n), c = P.cards[n]; if(!r || !c) return; cards[r.n] = c; var pl = pi[lc(c.plan || '')]; if(pl && c.part && c.part !== 'none') pl.rows.push({ r:r, part:c.part }); });
  var pairs = (P.pairs || []).map(function(x){ return { a:rowOf2(x.a), b:rowOf2(x.b), why:x.why || '' }; }).filter(function(x){ return x.a && x.b; });
  return { plans:plans, cards:cards, pairs:pairs, stale:P.key !== E.key() };   // saved with E.key(), the 99's fingerprint
}
E.planMap = function(){ try{ return planMap(ctx()); }catch(e){ return null; } };
function pinsNow(){ try{ return typeof window.pinnedKeys === 'function' ? window.pinnedKeys() : (S.keep || {}); }catch(e){ return S.keep || {}; } }
function engineSet(X){
  var s = {}, K = gCtx(X);
  // Claude's plan map names the deck's engines: never offered as cuts either.
  var PMe = planMap(X); if(PMe) Object.keys(PMe.cards).forEach(function(n){ if(PMe.cards[n].part === 'engine' && !s[lc(n)]){ s[lc(n)] = 'plan'; s[front(n)] = 'plan'; } });
  // Cards he pinned are never offered as a cut, by anything (Keep, 2026-10-20; one mark with Pin since 2026-10-21).
  Object.keys(pinsNow()).forEach(function(k){ s[k] = 'keep'; s[front(k)] = 'keep'; });
  comboList().forEach(function(o){ o.cards.forEach(function(n){ s[lc(n)] = 'combo'; s[front(n)] = 'combo'; }); });
  X.rows.forEach(function(r){
    if(r.cmd || r.basic || r.missing || s[lc(r.n)]) return;
    var why = cmdEngineBonus(r.c, X) > 0 ? 'commander' : gBits(r, K).cmdDep ? 'needs' : '';
    if(why){ s[lc(r.n)] = why; s[front(r.n)] = why; }
  });
  return s;
}
// '' or why the card is part of the open deck's engine: 'combo', 'commander' (repeats or untaps his ability) or 'needs' (its text needs him).
E.engine = function(n){ try{ var s = engineSet(ctx()); return s[lc(n)] || s[front(n)] || ''; }catch(e){ return ''; } };
function fixPairs(X, K, cuts, adds, why, max){
  var used = {}, out = [];
  var room = Math.max(0, gcLim() - X.gcs.length);
  cuts.forEach(function(o){
    if(out.length >= (max || 5)) return;
    var pick = null;
    for(var i = 0; i < adds.length; i++){
      var a = adds[i];
      if(used[a.c.n]) continue;
      if(a.need && !a.need(o)) continue;
      if(isGc(a.c) && !o.gc && room <= 0) continue;
      pick = a; break;
    }
    if(!pick) return;
    used[pick.c.n] = 1; if(isGc(pick.c) && !o.gc) room--;
    out.push({ out:o.n, inn:pick.c, why:why(o, pick) });
  });
  return out;
}
var FIXERS = {
  early:{ add:function(b){ return b.cheapAns && !b.narrow; }, cut:function(b, r){ return r.jobs.removal && (r.c.mv || 0) >= 4; }, why:function(o, a){ return a.c.n + ' answers a threat for ' + (a.c.mv || 0) + ' mana' + (o.jobs.removal ? '; ' + o.n + ' did it for ' + (o.c.mv || 0) + '.' : '.'); } },
  draw:{ add:function(b){ return b.draw; }, prefer:function(b){ return b.drawCheap ? 0.1 : 0; }, why:function(o, a){ return a.c.n + ' draws more cards than it costs' + ((a.c.mv || 0) <= 3 ? ', for ' + (a.c.mv || 0) + ' mana.' : '.'); } },
  lands:{ add:function(b, c){ return b.land || b.mdfc; }, cut:function(b, r){ return b.high && !r.jobs.removal && !r.jobs.wipes && !r.jobs.wincon; }, why:function(o, a){ return (a.b.mdfc ? a.c.n + ' is a spell that is also a land.' : a.c.n + ' is a land.') + (o.c.mv >= 6 ? ' ' + o.n + ' costs ' + o.c.mv + '.' : ''); }, basics:true },
  curve:{ cut:function(b){ return b.high; }, only:true, add:function(b){ return b.spell && !b.high; }, sameJob:true, maxMv:4, why:function(o, a){ return a.c.n + ' does the same job as ' + o.n + ' for ' + (a.c.mv || 0) + ' mana instead of ' + (o.c.mv || 0) + '.'; } },
  everybase:{ cut:function(b){ return b.narrow; }, only:true, add:function(b){ return b.cheapAns && !b.narrow; }, why:function(o, a){ return a.c.n + ' answers anything for ' + (a.c.mv || 0) + ' mana; ' + o.n + ' only answers one kind of thing.'; } },
  redundant:{ cut:function(b, r, t){ return t.worst && b['one:' + t.worst]; }, only:true, add:function(b){ return b.draw; }, why:function(o, a){ return 'Fewer of an effect that does not stack, and ' + a.c.n + ' draws cards instead.'; } },
  ramp:{ cut:function(b){ return b.rampLate || b.rampBig; }, only:true, add:function(b, c, K){ return b.ramp && (c.mv || 0) <= Math.max(2, K.C - 2); }, why:function(o, a){ return a.c.n + ' costs ' + (a.c.mv || 0) + ', so it gets the commander out a turn sooner than ' + o.n + ' (' + (o.c.mv || 0) + ').'; } },
  enablers:{ cut:function(b){ return b.pay && !b.feed; }, only:true, add:function(b){ return b.feed; }, why:function(o, a, K){ return a.c.n + ' ' + K.top.t.enW + '; ' + o.n + ' only rewards it.'; } },
  toomuch:{ cut:function(b, r, t){ return t.side === 'keep' ? b.keep && !b.sac : b.sac && !b.keep; }, only:true, add:function(b, c, K, t){ return t.side === 'keep' ? b.sac : b.keep; }, why:function(o, a, K, t){ return 'One plan: ' + (t.side === 'keep' ? 'sacrifice for value' : 'count your board') + '. ' + a.c.n + ' fits it; ' + o.n + ' pulls the other way.'; } },
  staples:{ add:function(b, c, K, t){ return !!t.ok[lc(c.n)]; }, sameJob:true, stapleJob:true, prefer:function(){ return 0.3; },
    why:function(o, a){ var st = stapleOf(a.c.n).staple; return a.c.n + ' is a staple (' + JOBW[st.job] + (st.note ? ': ' + st.note.replace(/\.$/, '') : '') + '). ' + o.n + ' does the same job.'; } },
  ramp10:{ add:function(b, c){ var f = feats(c); return b.rampAny && !oneShotMana(c, f) && (bk() >= 4 || !f.fast); }, maxMv:3, why:function(o, a){ return a.c.n + ' ramps for ' + (a.c.mv || 0) + ' mana.'; } },
  inter12:{ maxMv:3, add:function(b){ return b.inter && !b.narrow; }, prefer:function(b){ return b.cheapAns ? 0.1 : 0; }, why:function(o, a){ return a.c.n + ' answers or protects one thing for ' + (a.c.mv || 0) + ' mana.'; } },
  hyper:{ cut:function(b, r, t){ return b[t.hate]; }, only:true, add:function(b, c, K, t){ return !b[t.hate] && (t.hate === 'cmdDep' ? b.spell : b.aeRem && !b.etb); }, why:function(o, a, K, t){ return a.c.n + (t.hate === 'cmdDep' ? ' works without the commander.' : ' answers the hate card and is not switched off by it.'); } }
};
E.guideFix = function(key){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var F = FIXERS[key]; if(!F) return withNote([], 'No automatic fix for this one.');
    var K = gCtx(X), G = gTotals(X, K), cset = comboNameSet(), prot = protectedNames(X), t = {}, TN = tasteNo();
    var gl = E.guides(), me = gl.filter(function(x){ return x.key === key; })[0] || {};
    // Which side of a split plan to cut, which group is over, which hate card.
    if(key === 'toomuch') t.side = (G.T.keep || 0) <= (G.T.sac || 0) ? 'keep' : 'sac';
    if(key === 'redundant'){ var w = ONE_OF.map(function(g){ return { k:g.k, n:(G.T['one:' + g.k] || 0) - g.most }; }).sort(function(a, z){ return z.n - a.n; })[0]; t.worst = w && w.n > 0 ? w.k : ''; }
    if(key === 'hyper') t.hate = me.hate || 'etb';
    // Staples: exactly the ones the guideline lists as missing (on colour, useful in this many colours).
    if(key === 'staples'){ t.ok = {}; var sr = stapleRead(X); (sr ? sr.missing : []).forEach(function(c){ t.ok[lc(c.n)] = 1; }); }
    var bitsOf = {};
    var rows = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.must && !r.missing && !prot[lc(r.n)] && !prot[front(r.n)]; });
    rows.forEach(function(r){ bitsOf[r.n] = gBits(r, K); });
    var val = function(r){ return valueOf(r.c, X, true, cset).v; };
    // Cards a guideline counts that is short already: never offered as a cut for another one.
    var keepK = { cheapAns:v6(), draw:(G.T.draw || 0) < 12, land:(G.T.landish || 0) < 38 };
    function v6(){ return (G.T.cheapAns || 0) <= 3; }
    function safeCut(b){ return !(keepK.cheapAns && b.cheapAns && key !== 'everybase') && !(keepK.draw && b.draw && key !== 'redundant') && !b.land; }
    var cuts = rows.filter(function(r){ var b = bitsOf[r.n]; return F.cut ? F.cut(b, r, t) && (F.only || safeCut(b)) : false; });
    if(!F.only){
      // Then the weakest cards whose only job is the plan, like for like where possible.
      var spare = rows.filter(function(r){ var b = bitsOf[r.n]; return cuts.indexOf(r) < 0 && !b.land && safeCut(b) && !r.jobs.ramp && !r.jobs.removal && !r.jobs.wipes && !r.jobs.protection && !r.jobs.wincon && !r.jobs.tutor; });
      cuts = cuts.sort(function(a, z){ return val(a) - val(z); }).concat(spare.sort(function(a, z){ return val(a) - val(z); }));
    } else cuts.sort(function(a, z){ return val(a) - val(z); });
    var pool = candidatePool(X).map(function(c){ var r = mkRow(c); return { c:c, r:r, b:gBits(r, K) }; })
      .filter(function(a){ return F.add(a.b, a.c, K, t) && (!F.maxMv || (a.c.mv || 0) <= F.maxMv); })
      .map(function(a){ a.v = valueOf(a.c, X, false).v + (F.prefer ? F.prefer(a.b) : 0) + (ownedIn(a.c.n) ? 0.05 : 0) - (TN[lc(a.c.n)] ? 0.15 : 0); return a; })
      .sort(function(a, z){ return z.v - a.v; });
    if(F.sameJob) pool.forEach(function(a){ a.need = function(o){ var j = jobFor(o);
      if(F.stapleJob){ var sj = SJOB[(stapleOf(a.c.n) || {}).staple ? stapleOf(a.c.n).staple.job : ''] || ''; return sj === 'lands' ? !!o.f.land : sj === j || (sj && o.jobs[sj]); }
      return doesJob(j, a.c, a.r.f); }; });
    // Staples swap any card of their job, lands included, but never a card another guideline needs.
    if(key === 'staples') cuts = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.must && !r.missing && !prot[lc(r.n)] && !prot[front(r.n)] && !stapleOf(r.n) && (r.f.land || safeCut(gBits(r, K))); }).sort(function(a, z){ return val(a) - val(z); });
    if(F.basics && !pool.length){
      var col = (S.ci || [])[0], bn = col ? BASICS[col] : 'Wastes';
      pool = [{ c:{ n:bn, type:'Basic Land — ' + bn, o:'', cost:'', mv:0, ci:[], prod:[col || 'C'], legal:'legal', kw:[], basic:true, stats:{} }, b:{ land:1 }, v:0 }];
      pool[0].need = null;
    }
    var pairs = fixPairs(X, K, cuts, pool, function(o, a){ return F.why(o, a, K, t); }, 10);
    // Lands: when the pool runs out of lands, basics fill the rest.
    if(F.basics && pairs.length < 5){
      var col2 = (S.ci || [])[0], bn2 = col2 ? BASICS[col2] : 'Wastes', usedO = {};
      pairs.forEach(function(p){ usedO[p.out] = 1; });
      var need = Math.max(0, 38 - (G.T.landish || 0)) - pairs.length;
      cuts.filter(function(o){ return !usedO[o.n]; }).slice(0, Math.min(need, 5 - pairs.length)).forEach(function(o){
        pairs.push({ out:o.n, inn:{ n:bn2, type:'Basic Land — ' + bn2, o:'', cost:'', mv:0, ci:[], prod:[col2 || 'C'], legal:'legal', kw:[], basic:true, stats:{} }, why:bn2 + ' is a land.' + (o.c.mv >= 6 ? ' ' + o.n + ' costs ' + o.c.mv + '.' : '') });
      });
    }
    var found = pairs.length;
    pairs = fixPackage(pairs);
    pairs.forEach(function(p){ p.chg = E.guideDelta(p.out, p.inn); });
    return withNote(pairs, pairs.length ? '' : found
      ? 'None of the ' + words(found, 'swap') + ' found for this makes the deck better as a whole: each one costs more elsewhere than it fixes here. If the deck works, mark it fine; otherwise swap by hand from the cards listed above.'
      : 'Nothing in ' + short() + '\'s EDHREC pool fits this fix. Swap by hand from the cards listed above.');
  }catch(e){ return withNote([], 'Could not work out a fix: ' + e.message); }
};
// The swaps as one package, judged on the whole deck: the one that raises the deck score most goes
// first, then every other is scored again with it made, and so on, up to 5. A swap that does not
// raise the score by 0.1 with the earlier ones made is left out. Each keeps the score it moves
// (p.score { from, to }) and p.all is the score with every swap so far made.
function fixPackage(pairs){
  var base = E.score(); if(!base || !pairs.length) return pairs.slice(0, 5);
  var chosen = [], left = pairs.slice(), cur = base.raw;
  while(chosen.length < 5 && left.length){
    var best = null;
    left.forEach(function(p){
      var s = E.scoreWith(chosen.concat([p]).map(function(x){ return { out:x.out, inn:x.inn }; }));
      if(s && (!best || s.raw > best.s.raw)) best = { p:p, s:s };
    });
    if(!best || best.s.raw < cur + 0.1) break;
    best.p.score = { from:cur, to:best.s.raw, d:best.s.raw - cur };
    cur = best.s.raw;
    chosen.push(best.p); left.splice(left.indexOf(best.p), 1);
  }
  if(chosen.length) chosen.all = { from:base.raw, to:cur };
  return chosen;
}
/* Three swaps that raise one pillar (Tom, 2026-10-19: "in the what would raise it, Give 3 suggestions").
   The pillar's short parts name the jobs to add; the cuts are the weakest cards that hold nothing up and do no
   main job (ramp, removal, wipes, protection, tutors, finishers). Three separate options, each judged alone on the
   pillar's own score; one that lowers the deck score is left out. */
var RAISE_JOB = { draw:'draw', selection:'draw', tutor:'tutor', ramp:'ramp', cheapRamp:'ramp', fastMana:'ramp',
  removal:'removal', instantShare:'removal', counterspells:'removal', wipes:'wipes', protection:'protection',
  answers:'removal', finishers:'wincon', ways:'wincon', planFin:'wincon', winTurn:'wincon', lands:'lands', colours:'lands' };
var RAISE_WORD = { draw:'Card draw', tutor:'A tutor', ramp:'Ramp', removal:'Removal', wipes:'A board wipe', protection:'Protection', wincon:'A finisher', lands:'A land' };
function tasteNo(){ try{ return typeof window.tasteRejected === 'function' ? window.tasteRejected() : {}; }catch(e){ return {}; } }
function pillarRaw(p){
  var sw = 0, s = 0;
  // Unrounded: one swap in a 100-card deck moves a part only a little.
  ((p && p.parts) || []).forEach(function(x){ if(x.weight > 0){ sw += x.weight; s += x.weight * (x.raw != null ? x.raw : x.value); } });
  return sw ? 10 * s / sw : 0;
}
E.raiseFix = function(pk){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var P = E.pillars()[pk]; if(!P) return withNote([], '');
    var gaps = P.parts.filter(function(p){ return p.weight > 0 && p.value < 0.8 && RAISE_JOB[p.key]; })
      .sort(function(a, b){ return (b.weight * (1 - b.value)) - (a.weight * (1 - a.value)); });
    var jobs = uniq(gaps.map(function(p){ return RAISE_JOB[p.key]; }));
    if(!jobs.length) return withNote([], 'No swap can raise this one: what it is short of is not a job a card fills.');
    var tb = bk(), cset = comboNameSet(), prot = protectedNames(X), TN = tasteNo();
    var jobOf = function(c, f){ for(var i = 0; i < jobs.length; i++) if(doesJob(jobs[i], c, f)) return jobs[i]; return ''; };
    var adds = candidatePool(X).map(function(c){ var f = feats(c); return { c:c, f:f, job:jobOf(c, f) }; })
      .filter(function(a){ return a.job && !(tb <= 3 && (a.f.mld || (a.c.roles && a.c.roles.mld))) && !(tb <= 3 && nearBad(a.c.n, tb)); })
      .map(function(a){ a.v = valueOf(a.c, X, false).v + (ownedIn(a.c.n) ? 0.05 : 0) - (TN[lc(a.c.n)] ? 0.15 : 0); return a; })
      .sort(function(a, z){ return z.v - a.v; }).slice(0, 12);
    var cuts = X.rows.filter(function(r){
      return !r.cmd && !r.basic && !r.must && !r.missing && !r.f.land && !prot[lc(r.n)] && !prot[front(r.n)] &&
        !jobs.some(function(j){ return r.jobs[j] || jobFor(r) === j; }) &&
        !['ramp', 'removal', 'wipes', 'protection', 'tutor', 'wincon'].some(function(j){ return r.jobs[j] || jobFor(r) === j; });
    }).sort(function(a, z){ return valueOf(a.c, X, true, cset).v - valueOf(z.c, X, true, cset).v; }).slice(0, 10);
    var gap = function(j){ return gaps.filter(function(p){ return RAISE_JOB[p.key] === j; })[0]; };
    var pairs = fixPairs(X, null, cuts, adds, function(o, a){
      var g = gap(a.job), hv = g && typeof g.have === 'number' ? g.have : null, w = g && typeof g.want === 'number' ? g.want : null;
      return (g ? 'Adds to ' + g.label.toLowerCase() + (hv != null && w != null ? ' (now ' + hv + ' of ' + w + ')' : '') : RAISE_WORD[a.job]) + '. Out: ' + o.n + ', the card here the deck leans on least.';
    }, 10);
    if(!pairs.length) return withNote([], 'Nothing in ' + short() + '\'s EDHREC pool fills these jobs better than what you run.');
    // More pairs than fixPairs' one-per-cut: each cut with its three best adds, so three options can differ.
    var more = [];
    cuts.slice(0, 6).forEach(function(o){ var n = 0; adds.forEach(function(a){
      if(n >= 3 || (isGc(a.c) && !o.gc && Math.max(0, gcLim() - X.gcs.length) <= 0)) return;
      if(!pairs.some(function(p){ return p.out === o.n && p.inn === a.c; })) more.push({ out:o.n, inn:a.c, why:'', a:a, o:o });
      n++; }); });
    var base = E.score(), curD = base ? base.raw : 0, curP = pillarRaw(P), tried = [];
    pairs.concat(more.slice(0, 18)).forEach(function(p){
      if(!p.why){ var g = gap(p.a.job), hv = g && typeof g.have === 'number' ? g.have : null, w = g && typeof g.want === 'number' ? g.want : null;
        p.why = (g ? 'Adds to ' + g.label.toLowerCase() + (hv != null && w != null ? ' (now ' + hv + ' of ' + w + ')' : '') : RAISE_WORD[p.a.job]) + '. Out: ' + p.out + ', the card here the deck leans on least.'; }
      var l = [{ out:p.out, inn:p.inn }], pv = whatIf(l, function(){ return pillarRaw(E.pillars()[pk]); }), sc = E.scoreWith(l);
      if(!sc || pv < curP + 0.05 || sc.raw < curD - 0.001) return;
      tried.push({ out:p.out, inn:p.inn, why:p.why, pil:{ from:curP, to:pv }, score:{ from:curD, to:sc.raw, d:sc.raw - curD } });
    });
    tried.sort(function(a, b){ return (b.pil.to - a.pil.to) || (b.score.to - a.score.to); });
    var chosen = [], usedO = {}, usedI = {};
    tried.forEach(function(p){ if(chosen.length >= 3 || usedO[p.out] || usedI[p.inn.n]) return; usedO[p.out] = usedI[p.inn.n] = 1; chosen.push(p); });
    return withNote(chosen, chosen.length ? '' : 'Every swap found for this raises it but lowers the deck as a whole, so none is offered.');
  }catch(e){ return withNote([], 'Could not work out swaps: ' + e.message); }
};
/* ============ ENGINE.clashes: cards working against the deck (Tom picked B, 2026-10-21) ============
   Fixed rules, each a card whose text hurts a plan the deck runs. A card that only hurts opponents ("your
   opponents", "creatures you don't control") never counts. -> [{ n, plan, why }] */
function clashes(X){
  var th = {}; X.themes.forEach(function(h){ if(h.active && h.v >= 0.25) th[h.t.k] = h; });
  var creatures = X.rows.filter(function(r){ return /\bCreature\b/.test((r.c && r.c.type) || ''); }).reduce(function(t, r){ return t + (r.q || 1); }, 0);
  var tutors = X.rows.filter(function(r){ return r.jobs && r.jobs.tutor; }).length;
  var oppOnly = /\b(?:your opponents|each opponent|opponents|you don't control|an opponent controls|target opponent|nontoken creatures your opponents)\b/;
  var rules = [
    // A deck that wants its creatures to die (sacrifice, graveyard) likes a wipe.
    { plan:'a wide board', when:function(){ return (th.tokens || creatures >= 30) && !th.sacrifice && !th.graveyard; }, re:/\b(?:destroy|exile) all (?:creatures|nonland permanents|permanents)\b|\ball creatures get -\d+\/-\d+|\beach (?:player sacrifices|creature deals \d+ damage to itself)\b|deals \d+ damage to each creature/, why:'wipes your own wide board too' },
    { plan:'the graveyard', when:function(){ return th.graveyard || th.sacrifice; }, re:/exile all (?:cards from all )?graveyards|exile (?:all|each player's) graveyards?|if a (?:card|nontoken permanent|creature) would be put into a graveyard[^.]*exile it instead|cards in graveyards can't|creature cards in graveyards can't|players can't cast spells from graveyards/, why:'shuts off your own graveyard' },
    { plan:'reanimation', when:function(){ return th.graveyard; }, re:/creatures? (?:cards )?can't enter the battlefield from graveyards|if a nontoken creature would enter (?:the battlefield )?and it wasn't cast/, why:'stops your own creatures coming back' },
    { plan:'tutors', when:function(){ return tutors >= 3; }, re:/\bplayers can't search libraries\b|\bif a player would search a library\b/, why:'stops your own tutors' },
    { plan:'enter abilities', when:function(){ return th.etb; }, re:/creatures entering (?:the battlefield )?don't cause abilities to trigger|don't cause abilities to trigger/, why:'turns off your own enter abilities' },
    { plan:'many spells a turn', when:function(){ return th.spells || th.copyspell; }, re:/each player can't cast more than one spell each turn|players can't cast more than one spell/, why:'stops you casting your spells' },
    { plan:'tokens', when:function(){ return th.tokens || th.anytokens; }, re:/\btokens? (?:can't|don't) (?:be created|enter)|if a token would be created[^.]*instead|whenever a token[^.]*(?:its controller loses|sacrifice it)/, why:'punishes your own tokens' }
  ];
  var out = [];
  X.rows.forEach(function(r){
    if(r.basic || r.cmd || r.missing || !r.c) return;
    var o = tx(r.c);
    rules.forEach(function(ru){
      if(!ru.when() || !ru.re.test(o)) return;
      var hit = (o.match(ru.re) || [''])[0], i = o.indexOf(hit), near = o.slice(Math.max(0, i - 60), i + hit.length + 30);
      if(oppOnly.test(near)) return;
      out.push({ n:r.n, plan:ru.plan, why:r.n + ' ' + ru.why + ' (' + ru.plan + ').' });
    });
  });
  return out;
}
E.clashes = function(){ try{ return clashes(ctx()); }catch(e){ return []; } };

/* ============ ENGINE.trim: three ways back to 100 (Tom, 2026-10-21: "I want 3 options for cuts, since cards
   dont exist on their own") ============
   Each option is a whole package of cuts, scored together on the whole deck. Never a commander, a must-include,
   a card he marked Keep, a combo piece or an engine piece. The three differ on purpose: the best deck score,
   keeping every job near its target (cut from the jobs with the most to spare), and a lower curve. */
E.trim = function(){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var total = S.deck.length + (S.partner ? 2 : 1), n = total - 100;
    if(n <= 0) return withNote([], 'The deck is not over 100.');
    var prot = protectedNames(X), base = E.score(); if(!base) return withNote([], 'The deck score is not ready yet.');
    var cand = X.rows.filter(function(r){ return !r.cmd && !r.must && !r.missing && !prot[lc(r.n)] && !prot[front(r.n)]; });
    // One copy of each card (a basic can be cut once per option).
    var seen = {}; cand = cand.filter(function(r){ if(seen[r.n]) return false; seen[r.n] = 1; return true; });
    var one = cand.map(function(r){ var sc = E.scoreWith([{ out:r.n }]); return { r:r, n:r.n, v:sc ? sc.raw : 0, job:jobFor(r), mv:(r.c && r.c.mv) || 0, land:!!r.f.land }; })
      .sort(function(a, b){ return b.v - a.v; });
    var lands = X.rows.filter(function(r){ return r.f.land; }).reduce(function(t, r){ return t + (r.q || 1); }, 0), P = E.pillars(), lp = (((P.efficiency || {}).parts) || []).filter(function(p){ return p.key === 'lands'; })[0];
    var landWant = lp && typeof lp.want === 'number' ? lp.want : 36;
    // Cards each job has over its target, from the build plan (quotas) when there is one.
    var Q = S.quotas || {}, jobN = {};
    X.rows.forEach(function(r){ var j = jobFor(r); jobN[j] = (jobN[j] || 0) + (r.q || 1); });
    var spare = function(j){ return (jobN[j] || 0) - (j === 'lands' ? landWant : Q[j] != null ? Q[j] : 0); };
    function pick(order, limitLands){
      var out = [], landsCut = 0;
      for(var i = 0; i < order.length && out.length < n; i++){
        var c = order[i];
        if(c.land && limitLands && lands - landsCut - 1 < landWant) continue;
        out.push(c); if(c.land) landsCut++;
      }
      return out;
    }
    var opts = [];
    opts.push({ k:'score', label:'Best for the deck score', why:'The cuts the deck score misses least, taken together.', cuts:pick(one, true) });
    var byJob = one.slice().sort(function(a, b){ return spare(b.job) - spare(a.job) || b.v - a.v; });
    var jobOpt = [], used = {};
    for(var g = 0; g < n; g++){
      var c = byJob.filter(function(x){ return !used[x.n] && !(x.land && lands - jobOpt.filter(function(y){ return y.land; }).length - 1 < landWant); })
        .sort(function(a, b){ return spare(b.job) - spare(a.job) || b.v - a.v; })[0];
      if(!c) break; used[c.n] = 1; jobOpt.push(c); jobN[c.job]--;
    }
    opts.push({ k:'jobs', label:'Keep every job covered', why:'Cuts from the jobs that have the most cards over their target, so ramp, draw and answers stay at strength.', cuts:jobOpt });
    var curve = one.slice(0, Math.max(n * 3, 12)).filter(function(x){ return !x.land; }).sort(function(a, b){ return b.mv - a.mv || b.v - a.v; });
    opts.push({ k:'curve', label:'Lower the curve', why:'The most expensive of the cards the deck can spare, so it plays out faster.', cuts:curve.slice(0, n) });
    var sig = {};
    opts = opts.filter(function(o){ if(o.cuts.length < n) return false; var k2 = o.cuts.map(function(c){ return c.n; }).sort().join('|'); if(sig[k2]) return false; sig[k2] = 1; return true; });
    opts.forEach(function(o){
      var sc = E.scoreWith(o.cuts.map(function(c){ return { out:c.n }; }));
      o.score = { from:base.raw, to:sc ? sc.raw : base.raw };
      o.cuts = o.cuts.map(function(c){ return c.n; });
    });
    return withNote(opts, opts.length ? '' : 'There are not enough cards that can go: the rest are commanders, must-includes, pinned cards or combo and engine pieces.');
  }catch(e){ return withNote([], 'Could not work out the cuts: ' + e.message); }
};

/* ============ ENGINE.manaTune: the mana base, land by land (Tom said yes 2026-10-21, borrowed from DeckCheck) ============
   Land count against the target, colours the spells ask for against what the lands make, and lands that enter
   tapped. Swaps: a land in for the weakest spell when short of lands, a spell in for the weakest land when over,
   and land for land to fix colours or speed. Each scored alone on the whole deck; none that lowers it. */
E.manaTune = function(){
  try{
    var X = ctx(); if(!X.ok) return withNote([], X.why);
    var P = E.pillars(), lp = (((P.efficiency || {}).parts) || []).filter(function(p){ return p.key === 'lands'; })[0];
    var lands = X.rows.filter(function(r){ return r.f.land; }), landN = lands.reduce(function(t, r){ return t + (r.q || 1); }, 0), want = lp && typeof lp.want === 'number' ? lp.want : 36, delta = want - landN;
    var ci = S.ci || [], need = {}, make = {}, nNeed = 0;
    ci.forEach(function(k){ need[k] = 0; make[k] = 0; });
    X.rows.forEach(function(r){ if(r.f.land || !r.c) return; (String(r.c.cost || '').match(/\{([WUBRG])\}/g) || []).forEach(function(m){ var k = m[1]; if(need[k] != null){ need[k] += r.q || 1; nNeed += r.q || 1; } }); });
    var nMake = 0; lands.forEach(function(r){ (r.c.prod && r.c.prod.length ? r.c.prod : E.fetchProd(r.c, landsOf(X)) || []).forEach(function(k){ if(make[k] != null){ make[k] += r.q || 1; nMake += r.q || 1; } }); });
    var share = function(m, k, t){ return t ? m[k] / t : 0; };
    var short = ci.filter(function(k){ return share(need, k, nNeed) - share(make, k, nMake) >= 0.08; });
    var over = ci.filter(function(k){ return share(make, k, nMake) - share(need, k, nNeed) >= 0.08; });
    var tapped = function(c){ var o = tx(c); return /enters(?: the battlefield)? tapped/.test(o) && !/unless|if you control|you may pay/.test(o); };
    var prot = protectedNames(X), cset = comboNameSet(), TN = tasteNo();
    var val = function(c, inside){ return valueOf(c, X, inside, cset).v; };
    // Never past the Game Changer limit (Serra's Sanctum came up on a deck at 3 of 3, 2026-10-21).
    var gcRoom = Math.max(0, gcLim() - X.gcs.length), pool = candidatePool(X).filter(function(c){ return gcRoom > 0 || !isGc(c); });
    var landIn = pool.filter(function(c){ return isLand(c) && !isBasicN(c.n); }).map(function(c){
      var prod = c.prod || [], fix = short.filter(function(k){ return prod.indexOf(k) >= 0; }).length;
      return { c:c, v:val(c, false) + fix * 0.15 + (tapped(c) ? -0.1 : 0.05) - (TN[lc(c.n)] ? 0.15 : 0), fix:fix, tap:tapped(c) };
    }).filter(function(a){ return (a.c.prod || []).some(function(k){ return ci.indexOf(k) >= 0; }); }).sort(function(a, b){ return b.v - a.v; });
    short.forEach(function(k){ var bn = BASICS[k]; if(bn) landIn.push({ c:{ n:bn, type:'Basic Land — ' + bn, o:'', cost:'', mv:0, ci:[], prod:[k], legal:'legal', kw:[], basic:true, stats:{} }, v:-1, fix:1, tap:false }); });
    var landOut = lands.filter(function(r){ return !r.cmd && !r.must && !prot[lc(r.n)] && !prot[front(r.n)]; }).map(function(r){
      // A land that makes only colourless mana is a utility land picked on purpose (Darksteel Citadel, Reliquary Tower): never 'only colours you have plenty of'.
      var prod = r.c.prod || [], col = prod.filter(function(k){ return ci.indexOf(k) >= 0; }), onlyOver = col.length > 0 && col.every(function(k){ return over.indexOf(k) >= 0; });
      return { r:r, v:val(r.c, true) - (tapped(r.c) ? 0.2 : 0) - (onlyOver ? 0.15 : 0) - (!prod.length ? 0.05 : 0), tap:tapped(r.c), onlyOver:onlyOver };
    }).sort(function(a, b){ return a.v - b.v; });
    // A land comes in for a spell that does no main job, never for removal, ramp, a tutor or a finisher (Reanimate and
    // Deadly Rollick came up on Myrkul).
    var mainJob = function(r){ return ['ramp', 'removal', 'wipes', 'protection', 'tutor', 'wincon', 'draw'].some(function(j){ return r.jobs[j] || jobFor(r) === j; }); };
    var spellOut = X.rows.filter(function(r){ return !r.f.land && !r.cmd && !r.must && !r.basic && !r.missing && !prot[lc(r.n)] && !prot[front(r.n)] && !mainJob(r); })
      .sort(function(a, b){ var w = function(r){ return val(r.c, true) - ((r.c.mv || 0) >= 6 ? 0.15 : 0); }; return w(a) - w(b); });   // a land in: expensive spells go first
    var spellIn = pool.filter(function(c){ return !isLand(c); }).sort(function(a, b){ return val(b, false) - val(a, false); });
    var pairs = [], usedO = {}, usedI = {};
    function add(out, inn, why){ if(!out || !inn || usedO[out] || usedI[inn.n]) return; usedO[out] = 1; usedI[inn.n] = 1; pairs.push({ out:out, inn:inn, why:why }); }
    if(delta > 0) for(var i = 0; i < Math.min(delta, 3); i++){ var L = landIn.filter(function(a){ return !usedI[a.c.n]; })[0], so = spellOut.filter(function(r){ return !usedO[r.n]; })[0];
      if(L && so) add(so.n, L.c, 'A land in: ' + landN + ' lands against a target of ' + want + '. ' + so.n + ' is the spell the deck leans on least.'); }
    if(delta < 0) for(var j = 0; j < Math.min(-delta, 3); j++){ var lo = landOut.filter(function(a){ return !usedO[a.r.n]; })[0], si = spellIn.filter(function(c){ return !usedI[c.n]; })[0];
      if(lo && si) add(lo.r.n, si, 'A spell in: ' + landN + ' lands against a target of ' + want + '. ' + lo.r.n + ' is the land doing least' + (lo.tap ? ' and enters tapped' : '') + '.'); }
    landOut.filter(function(a){ return a.tap || a.onlyOver; }).slice(0, 4).forEach(function(a){
      var L2 = landIn.filter(function(x){ return !usedI[x.c.n] && !x.tap && (short.length ? x.fix > 0 : true); })[0];
      if(L2) add(a.r.n, L2.c, (a.tap ? a.r.n + ' enters tapped' : a.r.n + ' makes only colours you have plenty of') + (L2.fix ? '; ' + L2.c.n + ' makes ' + short.map(function(k){ return COLW[k] || k; }).join(' and ') + ', which the spells ask for more than the lands make.' : '; ' + L2.c.n + ' enters untapped.'));
    });
    var base = E.score(), keep = [];
    pairs.forEach(function(p){ var sc = E.scoreWith([{ out:p.out, inn:p.inn }]); if(!sc || !base) return; if(sc.raw < base.raw - 0.005) return; p.score = { from:base.raw, to:sc.raw }; keep.push(p); });
    var res = withNote(keep.slice(0, 6), keep.length ? '' : 'The mana base holds up: no land swap found makes the deck better.');
    res.info = { lands:landN, want:want, short:short, over:over, tapped:landOut.filter(function(a){ return a.tap; }).map(function(a){ return a.r.n; }) };
    return res;
  }catch(e){ return withNote([], 'Could not tune the mana: ' + e.message); }
};
var COLW = { W:'white', U:'blue', B:'black', R:'red', G:'green' };

/* ============ ENGINE.salt: Brewing Station's take on Commander Salt (Tom, 2026-10-21: "copy commander salt") ============
   Commander Salt rates a deck on Saltiness (EDHREC's per-card salt, players' 0 to 4 votes on how unhappy a card
   makes them), Threats (how dangerous it looks to the table), Combo (how much it takes to assemble its combos) and
   Synergy, then a level 1 to 10. Their weights are not public, so each part here is out of 10 and the level is the
   average. Salt per card comes from build/salt.json, slimmed nightly from EDHREC's list. */
var SALT = { data:null, p:null };
E.loadSalt = function(){
  if(SALT.data) return Promise.resolve(SALT.data);
  if(!SALT.p) SALT.p = fetch('salt.json').then(function(r){ return r.ok ? r.json() : null; }).then(function(j){ SALT.data = (j && j.s) || {}; SALT.at = j && j.at; return SALT.data; }, function(){ SALT.p = null; return {}; });
  return SALT.p;
};
function saltOf(n){ var d = SALT.data || {}; return d[n] != null ? d[n] : d[String(n).split(' // ')[0]] != null ? d[String(n).split(' // ')[0]] : 0; }
E.saltOf = function(n){ return saltOf(n); };
function saltScore(cards){ if(!cards.length) return 0; var tot = cards.reduce(function(t, c){ return t + c.s; }, 0), avg = tot / cards.length, top = cards.slice(0, 10).reduce(function(t, c){ return t + c.s; }, 0);
  return clamp((avg - 0.2) / 0.08, 0, 10) / 2 + clamp(top / 2.5, 0, 10) / 2; }
var THREAT = [
  ['stax', 'locks the table', /(?:players|opponents|each opponent|your opponents|each player) can't|can't (?:cast|untap|search)|costs? \{\d+\} more|don't untap|doesn't untap|skips? (?:their|his or her) (?:untap|draw)|spells? (?:your opponents|opponents|players) cast cost/],
  ['counter', 'counters spells', /\bcounter target\b/],
  ['draw', 'draws every turn', null],
  ['lands', 'pulls several lands', /search your library for (?:up to )?(?:two|three|x|any number of)[^.]*lands?|you may play (?:an )?additional lands?/],
  ['turns', 'takes extra turns', /take an extra turn/],
  ['mld', 'destroys lands', /destroy all lands|each player sacrifices [^.]*lands|destroy each land/]
];
E.salt = async function(){
  try{
    var X = ctx(); if(!X.ok) return { note:X.why };
    await E.loadSalt();
    var rows = X.rows.filter(function(r){ return !r.missing; }), cards = [], total = 0, seen = {};
    rows.forEach(function(r){ if(seen[r.n]) return; seen[r.n] = 1; var v = saltOf(r.n); if(v){ cards.push({ n:r.n, s:v, cmd:!!r.cmd }); total += v; } });
    cards.sort(function(a, b){ return b.s - a.s; });
    var th = {}, thN = 0;
    rows.forEach(function(r){
      if(r.basic) return;
      var o = tx(r.c), t = r.c.type || '', perm = !/\b(?:Instant|Sorcery)\b/.test(t);
      THREAT.forEach(function(k){
        var hit = k[0] === 'draw' ? perm && /\bdraws? (?:a|an|one|two|three|x|that many|\w+) cards?\b|\bdraw cards? equal/.test(o) && /\bwhenever\b|\bat the beginning of\b|\{t\}[^.]*:/.test(o) : k[0] === 'mld' ? (feats(r.c).mld || k[2].test(o)) : k[2].test(o);
        if(hit){ (th[k[0]] = th[k[0]] || []).push(r.n); thN++; }
      });
    });
    var cb = await E.combos(), list = (cb && cb.inDeck) || [];
    var wins = list.filter(function(o){ return o.inf || /win the game|infinite|each opponent loses/i.test(o.result || ''); });
    var best = wins.reduce(function(m, o){ return Math.min(m, o.mv || 99); }, 99);
    var combo = wins.length ? Math.min(10, Math.max(1, 12 - best) + Math.min(2, (wins.length - 1) * 0.5)) : 0;
    var sc = E.score(), syn = sc ? (sc.parts.filter(function(p){ return p.label === 'Synergy'; })[0] || {}).score || 0 : 0;
    var parts = [
      // Half the average salt of the rated cards, half the ten saltiest: a sum alone put every deck of his at 10
      // (totals 37 to 60, 2026-10-21). Average 0.2 is 0 and 1.0 is 10; the top ten at 25 is 10.
      { k:'salt', label:'Saltiness', score:saltScore(cards), line:'Rated cards average ' + (cards.length ? (total / cards.length).toFixed(2) : '0') + ' salt (0 to 4); the ten saltiest add up to ' + r1(cards.slice(0, 10).reduce(function(t, c){ return t + c.s; }, 0)) + '; ' + r1(total) + ' in all across ' + cards.length + ' cards.' },
      { k:'threat', label:'Threats', score:Math.min(10, thN * 0.4), line:thN + ' threat signals: ' + THREAT.filter(function(k){ return th[k[0]]; }).map(function(k){ return th[k[0]].length + ' ' + k[1]; }).join(', ') + '.' },
      { k:'combo', label:'Combo', score:combo, line:wins.length ? wins.length + ' winning or infinite combo' + (wins.length > 1 ? 's' : '') + ' in the deck; the cheapest needs ' + best + ' mana in all.' : 'No winning or infinite combo in the deck.' },
      { k:'syn', label:'Synergy', score:syn, line:'The deck score\'s synergy part.' }
    ];
    parts.forEach(function(p){ p.score = r1(p.score); });
    var level = Math.max(1, r1(parts.reduce(function(s2, p){ return s2 + p.score; }, 0) / parts.length));
    return { level:level, parts:parts, total:r1(total), cards:cards, threats:th, at:SALT.at || '' };
  }catch(e){ return { note:'Could not work out the salt: ' + e.message }; }
};
// The old name, for pages that still ask for traps.
E.traps = E.guides;

/* ============ ENGINE.answers: what the deck can answer, by kind of threat ============
   E.answers() -> { rows:[{ k, label, n, cheapest, instant, t3, t5, cards:[{n, mv, instant, mass}] }], gaps:[text] }
   Read off each card's rules text: which kinds of thing it removes, counters or exiles. A board wipe
   counts for every kind it clears and once more on the whole-board row. */
var ANS_K = [['creature', 'Creature'], ['artifact', 'Artifact'], ['enchantment', 'Enchantment'], ['planeswalker', 'Planeswalker'],
  ['stack', 'Spell on the stack'], ['graveyard', 'Graveyard'], ['board', 'Whole board']];
var ANS_PERM = ['creature', 'artifact', 'enchantment', 'planeswalker'];
var ANS_GY = /exile (?:all cards from |all |each opponent's |target player's |target opponent's |(?:up to \w+ )?target cards? from )[^.]*?graveyards?|exile (?:all |each )?graveyards|cards in graveyards can't|if a (?:card|nontoken creature)[^.]*?would be put into (?:an opponent's|a) graveyard/;
// Which permanent kinds a phrase names: "nonland permanent" is all four, "noncreature" takes creatures out.
function ansKinds(seg){
  var k = {};
  if(/\bpermanents?\b/.test(seg)) ANS_PERM.forEach(function(x){ k[x] = 1; });
  ANS_PERM.forEach(function(x){ if(new RegExp('\\b' + x + 's?\\b').test(seg)) k[x] = 1; });
  if(/\bany target\b/.test(seg)){ k.creature = 1; k.planeswalker = 1; }
  ANS_PERM.forEach(function(x){ if(new RegExp('\\bnon' + x + '\\b').test(seg)) delete k[x]; });
  return k;
}
var ANS_VERB = /\b(?:destroy|exile)s? |\bdeals? (?:\d+|x|that much|damage)|\bgets? [−-](?:\d+|x)\/[−-]|\bfights?\b|to (?:its|their) owners?'? hand|on (?:the )?(?:top|bottom) of (?:its|their) owners?'? library|into (?:its|their) owners?'? library|\bphases? out\b|\btap target\b[^.]*?doesn't untap|\bloses all abilities\b|can't (?:attack|block)/;
function ansHits(c, f, o){
  var k = {}, mass = false;
  if(!(f.removal || f.wipe || f.counter)) return { k:k, mass:false };
  if(f.counter && /\bcounter target (?:[a-z]+ )*?spell|\bcounter (?:that|it)\b/.test(o)) k.stack = 1;
  o.split(/\n|\.\s/).forEach(function(s){
    if(/from (?:a|your|an opponent's|their|its owner's) graveyard/.test(s) && !/\bon the battlefield\b/.test(s)) return;
    // Board wipes: everything of a kind, at once.
    var mm = s.match(/\b(?:destroy|exile) (?:all|each)\b([^.]*)|\ball ([^.]*?) get [−-]|\bdeals? (?:\d+|x) damage to each (creature|[^.]*?creature)|\breturn all ([^.]*?) to (?:their|its) owners?'? hands?|sacrifices? (?:all|each) ([^.]*)|then sacrifices the rest/);
    if(mm){
      var seg = mm[1] || mm[2] || mm[3] || mm[4] || mm[5] || 'nonland permanents';
      if(/\byou control\b/.test(seg) && !/don't control|opponents? controls?/.test(seg)) return;
      var kk = ansKinds(seg);
      if(Object.keys(kk).length){ Object.keys(kk).forEach(function(x){ k[x] = 1; }); mass = true; }
      return;
    }
    // Edicts: an opponent picks what goes.
    var ed = s.match(/(?:target (?:player|opponent)|each opponent|each player|defending player) sacrifices (?:a|an|one|two|x|\w+) ([^.,]*)/);
    if(ed){ Object.keys(ansKinds(ed[1])).forEach(function(x){ k[x] = 1; }); return; }
    if(!ANS_VERB.test(s) && !/^enchant /.test(s)) return;
    // Every "target ..." in the sentence, up to the words that end the target.
    var re = /\btarget ([^.;:]*)/g, m;
    while((m = re.exec(s))){
      var t = m[1].split(/ to | from | on the | into | gets? | deals? | fights? |, then |\bif\b|\bunless\b|\bwith\b|\bthat\b| and (?:put|draw|you|its|create|that|exile|destroy|return)/)[0];
      if(/\byou control\b/.test(t) && !/don't control|opponents? controls?/.test(t)) continue;
      if(/\bplayer\b|\bopponent\b/.test(t) && !/\bopponent controls\b/.test(t)) continue;
      Object.keys(ansKinds(t)).forEach(function(x){ k[x] = 1; });
    }
    if(/\bany target\b/.test(s) && /\bdeals?\b/.test(s)){ k.creature = 1; k.planeswalker = 1; }
  });
  // Auras that shut a permanent down (Pacifism, Darksteel Mutation).
  var en = o.match(/^enchant (creature|artifact|enchantment|planeswalker|permanent|nonland permanent|creature or planeswalker|artifact or creature)/);
  if(en && /enchanted [a-z ]*?(?:can't attack|can't block|loses all abilities|doesn't untap|activated abilities can't)/.test(o)) Object.keys(ansKinds(en[1])).forEach(function(x){ k[x] = 1; });
  return { k:k, mass:mass };
}
E.answers = function(){
  try{
    var X = ctx(); if(!X.ok) return { rows:[], gaps:[], note:X.why };
    var by = {}; ANS_K.forEach(function(a){ by[a[0]] = []; });
    X.rows.forEach(function(r){
      if(r.basic || r.missing) return;
      var c = r.c, o = tx(c), f = r.f || {};
      var hit = f.land ? { k:{}, mass:false } : ansHits(c, f, o), any = false;
      Object.keys(hit.k).forEach(function(x){ any = true; by[x].push({ n:r.n, mv:c.mv || 0, instant:!!(f.instant || (hit.k.stack && /\bInstant\b/.test(c.type || ''))), mass:hit.mass, cmd:r.cmd }); });
      if(hit.mass && any) by.board.push({ n:r.n, mv:c.mv || 0, instant:!!f.instant, mass:true, cmd:r.cmd });
      if(ANS_GY.test(o)) by.graveyard.push({ n:r.n, mv:f.land ? 0 : c.mv || 0, instant:/\bInstant\b/.test(c.type || '') || (c.kw || []).indexOf('Flash') >= 0 || /^[^:"]{0,70}: [^\n]*exile/m.test(o), mass:/all|each|can't|would be put/.test(o.match(ANS_GY)[0]), cmd:r.cmd });
    });
    var rows = ANS_K.map(function(a){
      var L = by[a[0]].sort(function(x, z){ return x.mv - z.mv || (x.n < z.n ? -1 : 1); });
      return { k:a[0], label:a[1], n:L.length, cheapest:L.length ? L[0].mv : null, instant:L.filter(function(x){ return x.instant; }).length,
        t3:L.filter(function(x){ return x.mv <= 3; }).length, t5:L.filter(function(x){ return x.mv <= 5; }).length, cards:L };
    });
    var R = {}; rows.forEach(function(r){ R[r.k] = r; });
    var gaps = [];
    var KW = { creature:'a creature', artifact:'an artifact', enchantment:'an enchantment', planeswalker:'a planeswalker' };
    ANS_PERM.forEach(function(x){
      var r = R[x];
      if(!r.n) gaps.push('Nothing removes ' + KW[x] + '.');
      else if(r.n === 1) gaps.push('Only ' + r.cards[0].n + ' removes ' + KW[x] + '.');
    });
    if(R.creature.n && !R.creature.instant) gaps.push('No creature answer at instant speed: every one waits for your turn.');
    if(R.creature.n && !R.creature.t3) gaps.push('No creature answer you can cast by turn 3.');
    if(!R.stack.n && (S.ci || []).indexOf('U') >= 0) gaps.push('No counterspells in a blue deck.');
    if(!R.graveyard.n) gaps.push('Nothing exiles a graveyard.');
    if(!R.board.n && !X.goWide && !window.NO_WIPES) gaps.push('No board wipe to come back from a board that got away.');
    return { rows:rows, gaps:gaps, goWide:X.goWide };
  }catch(e){ return { rows:[], gaps:[], note:'Could not read the answers: ' + e.message }; }
};
function partOf(p, key){ return ((p && p.parts) || []).filter(function(x){ return x.key === key; })[0] || null; }

/* ============ ENGINE.score: one score for the whole deck ============
   Tom, 2026-10-10: "swaps dont happen in isolation, each card is part of a cohesive whole". Every
   swap, Fix row and the toast after a change judge a change by what it does to this one number.
   Tom, 2026-10-22: "Cant we combine them". The one headline number. Six parts out of 10, equal weight
   (Tom has not set weights), averaged unrounded:
     Consistency     the Consistency pillar: card draw, tutors, card selection, recursion
     Efficiency      the Efficiency pillar: average mana value, ramp, cheap ramp, lands, coloured sources, fast mana
     Interaction     the Interaction pillar: removal, wipes, counterspells, protection, instant speed (70%), and
                     the answer grid (30%): creature, artifact, enchantment, planeswalker each answered twice
     Win conditions  the Win conditions pillar: ways to win (each the chance to draw one of its cards by turn 8),
                     finishers, finishers the plan feeds, combos, the commander as a threat, goldfish win turn
     Synergy         links among the plan cards (no staple job), weighed, engine pieces twice; 70%, with the
                     strongest plan's strength 30%; less 0.4 for each card that clashes with the plan (2 at most)
     Guidelines      the checked guidelines: Good 1, Watch 0.5, Fix 0 (habits, ones he marked fine, and the four
                     that count what a pillar already scores, card draw, lands, ramp and targeted interaction, left out)
   Each pillar is the weighted average of its parts (see ENGINE.pillars); the old pillar average ("Overall")
   is gone, so nothing is counted twice.
   E.score()            -> { score, parts:[{ k, label, score, line }] } for the open deck
   E.scoreWith(changes) -> the same for the deck with [{ out:name, inn:card }] made, the deck untouched
   A what-if reuses the real deck's test games (the goldfish turn) and its combos, less any it breaks. */
var SCX = {};   // scores by deck picture
var GUIDE_IN_PILLAR = { draw:1, lands:1, ramp10:1, inter12:1 };
function scoreNow(){
  var X = ctx(); if(!X.ok) return null;
  var cl = comboList();
  var key = X.key + '|' + JSON.stringify(S.trapOff || {}) + '|' + cl.length + '|' + STAP.cards.length + '|' + ((S.plan && S.plan.at) || '');
  if(SCX[key]) return SCX[key];
  var P = E.pillars(), parts = [];
  var short3 = function(p){ return ((p && p.parts) || []).filter(function(x){ return x.weight > 0 && x.value < 0.7; }).slice(0, 2).map(function(x){ return x.label.toLowerCase(); }); };
  var pl = function(k, label, p){ var g = short3(p); parts.push({ k:k, label:label, score:pillarRaw(p), line:(p.verdict || '').replace(/\..*$/, '') + (g.length ? '; short on ' + g.join(' and ') : '') + '.' }); };
  pl('cons', 'Consistency', P.consistency);
  pl('eff', 'Efficiency', P.efficiency);
  pl('inter', 'Interaction', P.interaction);
  // Win conditions (Tom, 2026-10-22): the Win conditions pillar, so a swap that takes a way to win away shows it.
  var wy = partOf(P.wincons, 'ways'), wf = partOf(P.wincons, 'finishers');
  parts.push({ k:'win', label:'Win conditions', score:pillarRaw(P.wincons),
    line:(wy ? 'Ways to win ' + wy.have + ' (aim ' + wy.want + ')' : '') + (wf ? ', ' + wf.have + ' finishers' : '') + (P.winTurn ? ', wins on turn ' + P.winTurn + ' in test games' : '') + '.' });
  // Synergy
  var L = buildLinks(X);
  var plan = X.rows.filter(function(r){ return !r.cmd && !r.basic && !r.missing && !r.f.land && !r.jobs.lands && !Object.keys(r.jobs).some(function(j){ return STAPLE[j]; }); });
  // How much works together: each plan card's links (up to 8) against 30 plan cards fully linked
  // (The Command Zone's template has about 30 plan cards). Fewer plan cards or fewer links score lower.
  // Engine pieces (see engineSet) count their links twice. Rising toward 1 with no ceiling, so one
  // more linked card always counts: 160 links gives 0.63, 240 gives 0.78.
  var ES = engineSet(X), nEng = 0;
  // Links are weighed now (C): each card's link weights added up, up to 12 (8 plain links' worth and then some).
  var mass = r1(plan.reduce(function(s, r){ var e = ES[lc(r.n)]; if(e) nEng++; var wsum = (L.byCard[r.n] || []).reduce(function(t, x){ return t + (x.w || 1); }, 0); return s + Math.min(12, wsum) * (e ? 2 : 1); }, 0));
  var massV = 1 - Math.exp(-mass / 200);
  // B: cards working against the deck's own plan cost the synergy score, 0.4 each, 2 at most.
  var CL = clashes(X), clashCut = Math.min(2, 0.4 * CL.length);
  var top = X.themes.filter(function(h){ return h.active; }).sort(function(a, z){ return z.v - a.v; })[0];
  var topV = top ? top.v : 0;
  parts.push({ k:'syn', label:'Synergy', score:Math.max(0, 10 * (0.7 * massV + 0.3 * topV) - clashCut),
    line:(CL.length ? words(CL.length, 'clash', 'clashes') + ' between cards (-' + r1(clashCut) + '); ' : '') + plan.length + ' plan cards with ' + mass + ' weighted links between them' + (nEng ? ', the ' + words(nEng, 'engine piece') + ' counted twice' : '') + (top ? '; strongest plan ' + top.t.label + ' at ' + Math.round(topV * 100) + '%' : '; no plan found') + '.' });
  // Guidelines
  // The guidelines that count what a pillar already scores (card draw, lands, ramp, targeted interaction) are left out here.
  var gl = E.guides().filter(function(t){ return t.status !== 'habit' && !GUIDE_IN_PILLAR[t.key]; });
  var gv = { good:1, watch:0.5, fix:0 }, gs = gl.reduce(function(s, t){ return s + (gv[t.status] != null ? gv[t.status] : 1); }, 0);
  var nf = gl.filter(function(t){ return t.status === 'fix'; }).length, nw = gl.filter(function(t){ return t.status === 'watch'; }).length;
  parts.push({ k:'guide', label:'Guidelines', score:gl.length ? 10 * gs / gl.length : 10,
    line:(gl.length - nf - nw) + ' of ' + gl.length + ' met, ' + nw + ' to watch, ' + nf + ' to fix.' });
  // Shown to one decimal, averaged unrounded: one swap moves a 100-card deck only a little.
  parts.forEach(function(p){ p.v = clamp(p.score, 0, 10); p.score = r1(p.v); });
  var total = parts.reduce(function(s, p){ return s + p.v; }, 0) / parts.length;
  var res = { score:r1(total), raw:total, parts:parts };
  var ks = Object.keys(SCX); if(ks.length > 300) SCX = {};
  SCX[key] = res;
  return res;
}
// Runs fn on the deck with the changes made, then puts everything back as it was.
function whatIf(changes, fn){
  var X0 = ctx(), sim0 = sim(X0), cl0 = comboList().slice();
  // Near combos the changes complete count once every piece is in.
  var ins = changes.filter(function(c){ return c.inn; }).map(function(c){ return c.inn.n; });
  nearAllList().forEach(function(o){ if(o.missing && ins.some(function(n){ return sameName(n, o.missing) || sameName(o.missing, n); })) cl0.push({ cards:o.cards.concat(o.cards.some(function(n){ return sameName(n, o.missing); }) ? [] : [o.missing]), result:o.result, inf:o.inf, mvNeeded:o.mvNeeded }); });
  var keep = { deck:S.deck, CTX:CTX, PIL:PIL, GK:GK, MID:MID, PEX:PEX };
  try{
    var d = S.deck.slice(), pex = {};
    changes.forEach(function(ch){
      var i = -1, k;
      if(ch.out){ for(k = 0; k < d.length && i < 0; k++) if(d[k].n === ch.out) i = k; for(k = 0; k < d.length && i < 0; k++) if(sameName(d[k].n, ch.out) || sameName(ch.out, d[k].n)) i = k; }
      var e = null;
      if(ch.inn){
        var c = ch.inn;
        if(isBasicN(c.n)) e = { n:c.n, role:'lands', mv:0, basic:true, prod:[basicColour(c.n)] };
        else {
          if(!pcard(c.n)){ pex[lc(c.n)] = c; pex[front(c.n)] = c; }
          var role = 'synergy';
          try{ role = typeof roleForIn === 'function' ? roleForIn(c, i >= 0 ? d[i] : null) : role; }catch(x){}
          e = { n:c.n, role:role, mv:c.mv || 0, gc:isGc(c) };
        }
      }
      if(i >= 0 && e) d[i] = e; else if(i >= 0) d.splice(i, 1); else if(e) d.push(e);
    });
    PEX = pex; S.deck = d; WIF.on = true; WIF.sim = sim0; WIF.combos = cl0;
    return fn();
  } finally {
    WIF.on = false; S.deck = keep.deck; CTX = keep.CTX; PIL = keep.PIL; GK = keep.GK; MID = keep.MID; PEX = keep.PEX;
  }
}
E.score = function(){ try{ return scoreNow(); }catch(e){ return null; } };
// The smallest change in the deck score that counts as a change: one swap in six parts of a 100-card deck.
E.STEP = 0.02;
// "8.1 → 8.4", two decimals when one would show no change.
E.scorePair = function(a, b){ var d = a.toFixed(1) === b.toFixed(1) && a !== b ? 2 : 1; return a.toFixed(d) + ' → ' + b.toFixed(d); };
E.scoreWith = function(changes){ try{ return whatIf(changes || [], scoreNow); }catch(e){ return null; } };
// Before and after for one swap: { from, to, d, part } where part names the part that moved most.
E.scoreDelta = function(outName, inCard){
  var a = E.score(), b = E.scoreWith([{ out:outName || null, inn:inCard || null }]);
  if(!a || !b) return null;
  var big = null;
  b.parts.forEach(function(p){ var q = a.parts.filter(function(x){ return x.k === p.k; })[0]; if(!q) return; var dv = p.v - q.v; if(!big || Math.abs(dv) > Math.abs(big.d)) big = { k:p.k, label:p.label, from:q.v, to:p.v, d:dv }; });
  var dp = {}; b.parts.forEach(function(p){ var q = a.parts.filter(function(x){ return x.k === p.k; })[0]; if(q) dp[p.k] = p.v - q.v; });
  return { from:a.raw, to:b.raw, d:b.raw - a.raw, part:big && Math.abs(big.d) >= 0.05 ? big : null, parts:dp };
};

/* ============ ENGINE.holds: cards the deck cannot lose (the synergy map's third group) ============
   Engines (most linked) and loners (linked to nothing) come from E.links. A card holds the deck up when
   cutting it takes something away that nothing else covers: a combo the deck runs loses a piece, a
   plan's payoffs are left with 2 or fewer cards feeding them, or it is the only answer to a kind of
   permanent. -> [{ n, why:[text] }] */
E.holds = function(){
  try{
    var X = ctx(); if(!X.ok) return [];
    var out = {}, add = function(n, why){ (out[n] = out[n] || []).push(why); };
    var inC = {};
    comboList().forEach(function(o){ o.cards.forEach(function(n){ var r = rowOf(n); if(r && !r.cmd) (inC[r.n] = inC[r.n] || []).push(o); }); });
    Object.keys(inC).forEach(function(n){
      var L = inC[n], other = L[0].cards.filter(function(x){ return !sameName(x, n) && !sameName(n, x); });
      add(n, L.length === 1 ? 'a piece of the combo with ' + other.join(' + ') : 'a piece of ' + L.length + ' combos, such as the one with ' + other.join(' + '));
    });
    var ES = engineSet(X);
    X.rows.forEach(function(r){
      var w = ES[lc(r.n)];
      if(w === 'commander') add(r.n, 'lets ' + short() + ' use its own ability more often (copies it, untaps it or gives it haste)');
      else if(w === 'needs') add(r.n, 'its text needs ' + short());
    });
    X.themes.forEach(function(h){
      if(!h.active || h.v < 0.2) return;
      var feeders = h.enRows.filter(function(r){ return !r.cmd; });
      var pays = h.payRows.filter(function(r){ return feeders.indexOf(r) < 0 || feeders.length > 1; });
      if(feeders.length && feeders.length <= 3 && pays.length >= 2)
        feeders.forEach(function(r){ add(r.n, 'one of ' + words(feeders.length, 'card') + ' that ' + (feeders.length === 1 ? h.t.enW : h.t.enN) + ', for ' + words(pays.length, 'payoff')); });
    });
    var A = E.answers(), KW = { creature:'a creature', artifact:'an artifact', enchantment:'an enchantment', planeswalker:'a planeswalker' };
    (A.rows || []).forEach(function(r){ if(KW[r.k] && r.n === 1 && !r.cards[0].cmd) add(r.cards[0].n, 'the only card that removes ' + KW[r.k]); });
    return Object.keys(out).map(function(n){ return { n:n, why:uniq(out[n]) }; }).sort(function(a, z){ return z.why.length - a.why.length || (a.n < z.n ? -1 : 1); });
  }catch(e){ return []; }
};

// A short fingerprint of the 100 (commander and every card, copies counted). A shelf
// row's sum is out of date when row.sum.key !== ENGINE.key() for that deck.
E.key = function(){
  if(!has()) return '';
  var s = [S.cmd.n, S.partner ? S.partner.n : ''].concat((S.deck || []).map(function(d){ return d.n; }).sort()).join('|');
  var h = 0x811c9dc5;
  for(var i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36) + '.' + (S.deck || []).length;
};

/* ============ ENGINE.summary ============ small, for the shelf row and Compare (well under 4 KB) */
E.summary = function(){
  try{
    var X = ctx(); if(!X.ok) return null;   // no card data yet: nothing worth storing
    var P = E.pillars(), roles = { lands:0, ramp:0, tutor:0, draw:0, removal:0, wipes:0, protection:0, wincon:0, synergy:0 };
    (S.deck || []).forEach(function(d){ var k = fixOf(d.n) || d.role || 'synergy'; if(roles[k] != null) roles[k]++; });
    var curve = [0, 0, 0, 0, 0, 0, 0, 0], mvSum = 0, mvN = 0;
    spellsOf(X).forEach(function(r){ var m = r.c.mv || 0; curve[Math.min(7, Math.floor(m))] += r.q; mvSum += m * r.q; mvN += r.q; });
    var th = X.themes.filter(function(h){ return h.active; }).slice(0, 3).map(function(h){ return h.t.label; });
    var pr = E.price();
    return {
      key:E.key(), at:Date.now(),
      cmd:S.cmd.n, partner:S.partner ? S.partner.n : null, art:(S.cmd.img || '').replace('/normal/', '/art_crop/'),
      ci:(S.ci || []).slice(), bracket:S.bracket || null,
      // sv 2: o is the deck score (ENGINE.score), s and g its synergy and guidelines parts. Before, o was the pillar average.
      pillars:(function(){ var sc = E.score(), pt = function(k){ var q = sc && sc.parts.filter(function(x){ return x.k === k; })[0]; return q ? q.score : null; };
        return { c:P.consistency.score, e:P.efficiency.score, i:P.interaction.score, w:P.wincons.score, s:pt('syn'), g:pt('guide'), o:sc ? sc.score : null, sv:2 }; })(),
      roles:roles, curve:curve, avgMv:mvN ? r2(mvSum / mvN) : 0, gcs:X.gcs.length,
      combos:(CB.res && CB.key === namesSig()) || (S.lastCheck && S.lastCheck.combos) ? comboList().length : null,
      themes:th, usd:pr.usd, names:X.rows.filter(function(r){ return !r.basic; }).map(function(r){ return r.n; }), winTurn:P.winTurn || null
    };
  }catch(e){ return null; }
};

// Loads what the sync calls can use (combos, the exchange rate). Call it before
// pillars() or summary() when combos should count; it never rejects.
E.prime = function(){
  return Promise.all([E.combos().catch(function(){ return null; }), E.rate().catch(function(){ return null; })]).then(function(){ return true; });
};
// The TARGET table, for pages that want to show what a pillar aims for.
E.targets = function(b){
  var i = (b || bk()) - 1, o = {}; Object.keys(TARGET).forEach(function(k){ o[k] = TARGET[k][i]; });
  // This deck's own adjustment: a go-wide deck has no board wipe target (see the Interaction pillar).
  try{ if(has() && (!b || b === bk()) && ctx().goWide) o.wipes = null; }catch(e){}
  if(window.NO_WIPES) o.wipes = null;
  return o;
};
E.version = '1';

window.ENGINE = E;
})();
