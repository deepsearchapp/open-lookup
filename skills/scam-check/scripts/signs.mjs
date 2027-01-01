// Wording that English scams use often and ordinary mail and texts rarely do.

// Joins the lines of a pattern. It matches whole words in any case, within one sentence unless it uses [^].
const words = (parts, ...values) => new RegExp('(?<!\\w)(?:' + String.raw(parts, ...values).replace(/\s*\n\s*/g, '') + ')(?!\\w)', 'i');

const access = 'account|a/c|access|card|sim|service|wallet|membership|subscription|mail ?box|e-?mail|password|electricity|power|banking|yono|paytm';
const parcel = 'package|parcel|delivery|redelivery|shipment|shipping';
const money = '(?:[$£€₹]|rs\\.?|usd|inr|gbp|eur) ?';

export const signs = [
  ['time pressure', words`
    urgent(?:ly)?|immediately|immediate (?:action|attention|response|verification)|without delay|act (?:now|fast)
    |(?:final|last) (?:notice|warning|reminder|attempt)|within (?:the next )?\d+ ?(?:min(?:ute)?s?|h(?:ou)?rs?)
    |expir(?:es?|ing) (?:today|tonight|tomorrow|soon)
  `],
  ['threat of losing access', words`
    (?:${access})\b.{0,60}\b(?:suspended|suspension|blocked|locked|disabled|closed|closure|deactivat(?:ed|ion)|restrict(?:ed|ions?)
      |(?:is|been|be|temporarily) limited|frozen|terminat(?:ed|ion)|cancell?ed|disconnect(?:ed|ion)?|expir(?:ed?|es|ing|y|ation)|on hold|revoked|stopped|deleted
      |will (?:be |get )?(?:block|suspend|close|deactivate))
    |(?:suspend|block|lock|clos|deactivat|freez)(?:e|ing)? (?:your|the) (?:\w+ ){0,3}(?:${access})
    |avoid (?:\w+ ){0,3}(?:suspension|deactivation|interruption|disconnection|termination|closure)|los(?:e|ing) (?:your )?access
  `],
  ['request for a secret', words`
    (?<!\b(?:never|not|don't|won't) )(?:send|share|reply|tell|enter|confirm|provide|forward|read (?:me|us|out|back)|give|update|verify|submit)\b
    [^.?!\n]{0,50}\b(?:password|pin|otp|passcode|verification code|one[- ]time code|seed phrase|recovery phrase|private key|cvv
      |card (?:number|details)|bank (?:account )?details|social security number|ssn|pan (?:card|number|no)|login details|credentials)
  `],
  ['request to confirm or update details', words`
    (?:re-?)?(?:confirm|verify|validate|update|complete|correct) (?:[\w-]+ ){0,4}(?:account|a/c|identity|id|payment|billing|wallet|card
      |(?:account|personal|payment|billing|bank|tax|delivery|contact|address|login|your|shipping|the) (?:details?|info(?:rmations?)?|records?))
    |kyc
  `],
  ['alert about something you did not do', words`
    (?:this|it) (?:was|is)(?: not|n't) you|wasn'?t you|(?:did not|didn'?t) (?:request|recogni[sz]e|make|authori[sz]e|initiate|perform)|(?:do not|don'?t) recogni[sz]e
    |(?:unusual|suspicious|irregular|unrecogni[sz]ed|unauthori[sz]ed|fraudulent) (?:\w+ ){0,2}(?:activity|activities|sign-?in|log-?in|transactions?|payments?|payee|device|access|attempts?)
    |new (?:device|payee|ip address)
  `],
  ['mail held back or mailbox full', words`
    (?:undelivered|pending|blocked|held|quarantined) (?:\w+ ){0,2}(?:e-?mails?|messages?)|(?:mail ?box|storage|quota)\b.{0,60}\b(?:is (?:almost |\d+% )?full|exceeded)
  `],
  ['greeting by email address', words`(?:dear|hi|hello|hey|attention)[ :,]+(?:user[ :,]+)?[\w.+-]+@[\w.-]*\w`],
  ['prize, refund or other money to collect', words`
    you(?:'ve| have)?(?: \w+)? won(?!')|has won|you are (?:a |the )?(?:lucky )?winner|you(?:'ve| have) (?:\w+ )?been (?:selected|chosen)
    |congrat\w*\b[^]{0,80}\b(?:won(?!')|winner|selected|chosen|prize|reward|gift|lucky)
    |claim (?:your|the|this)\b.{0,30}\b(?:prize|reward|gift|bonus|refund|winnings?|funds?)
    |tax refund|refund of ${money}\d+|(?:eligible|entitled|due) (?:for |to )?(?:an? )?(?:\w+ ){0,3}(?:refund|compensation)
    |unclaimed|lucky draw|jackpot|lottery|inheritance|cash prize
  `],
  ['delivery problem', words`
    (?:${parcel}|courier|order)\b.{0,90}\b(?:(?:can|could|has|was)(?: ?not|n't) (?:be |been )?(?:deliver|complet|ship)\w*
      |un(?:able|successful)|fail(?:ed|ure)|missed|incomplete|in?correct|wrong|invalid|on hold|held|pending|returned|reschedule|warehouse|customs)
    |(?:unable to|could not|couldn't|cannot|can't|failed to|tried to|attempted to|missed)(?: \w+){0,3} (?:deliver(?:y|ed)?|parcel|package)
  `],
  ['delivery fee', words`
    (?:pay|unpaid|outstanding|owe)\b.{0,50}\b(?:${parcel}|customs|import|postage)
    |(?:${parcel}|customs|import)\b.{0,60}\b(?:pay (?:the|an?|your|for|now)|unpaid|outstanding|(?:not|n't) (?:been )?paid|(?:fees?|dut(?:y|ies)) (?:of|is|are|due))
  `],
  ['fee, fine or debt to pay', words`
    (?:unpaid|outstanding|overdue|past[- ]due) (?:\w+ ){0,3}(?:tolls?|fines?|fees?|balance|invoices?|bills?|payments?|amount|tax(?:es)?|debts?|charges?|loan|parking)
    |(?:tolls?|bills?|payments?|invoices?|balance|loan|fees?|tax(?:es)?) (?:\w+ ){0,4}(?:unpaid|overdue|outstanding)
    |you owe|(?:parking|traffic|speeding|toll) (?:fine|charge|fee|invoice|violation|payment)s?
    |avoid (?:\w+ ){0,3}(?:penalt(?:y|ies)|late fees?|fines?|additional (?:charges|fees))|be(?:en)? fined|legal action|arrest warrant
  `],
  ['unusual payment method', words`
    (?:(?<!best )buy|purchase|pick up|send|scratch|pay|need)\b.{0,40}\bgift ?cards?|bitcoins?|btc|usdt|ethereum|crypto(?:currency)?|western union|moneygram|wire transfer
  `],
  ['remote access software', words`any ?desk|team ?viewer|quick ?assist|rust ?desk|ultra ?viewer|screen ?connect`],
  ['familiar person with a new number', words`
    (?:mum|mom|mummy|mommy|dad|daddy|son|daughter)\b[^]{0,200}\b(?:new (?:number|phone)|friend'?s phone
      |(?:broke|broken|smashed|cracked|dropped|damaged|lost) (?:my|the) (?:phone|mobile|screen)
      |(?:phone|mobile|screen)\b.{0,30}\b(?:broke|broken|smashed|cracked|dropped|damaged|lost|stolen|not working))
    |my (?:new|temporary) number
  `],
  ['job or easy money offer', words`
    (?:part[- ]?time|home[- ]based) (?:\w+ )?jobs?|(?:daily|extra|passive|guaranteed) (?:salary|income|wages?|profits?|earnings?|returns?)
    |(?:earn|make|salary|income|pay(?:s|ing)?)\b.{0,30}${money}\d[\d,.]*k?(?: ?(?:-|to) ?(?:${money})?\d[\d,.]*k?)? ?(?:/|per|a|every) ?(?:day|week)
  `],
  ['move to another chat app', words`
    (?:on|via|through|to|by|in|add|join|our|a|contact) (?:\w+ ){0,3}(?:whats ?app|telegram)|whats ?app (?:me|no|number)
  `],
  ['reply needed to open the link', words`
    reply\b.{0,20}\b(?:y|yes|1|ok)\b[^]{0,160}\b(?:link|re-?open|exit|activate)|copy the link\b.{0,50}\bsafari
  `],
];

export const invisible = /[\u00ad\u034f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

// Removes invisible characters, decorative letters and line wrapping, and puts each sentence on its own line.
export function plain(text) {
  return text.normalize('NFKC')
    .replace(invisible, '')
    .replace(/[‘’`´]/g, "'")
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/([^\n])\n(?=[^\n])/g, '$1 ')
    .replace(/(?<!\b(?:[Nn]o|[Rr]s|M[rs]s?|Dr|St))([.!?]) +(?=[A-Z])/g, '$1\n');
}
