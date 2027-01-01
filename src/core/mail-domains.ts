import { registeredNames } from "./domain-name.js";

/** What an address at a domain says about its owner, unless the domain belongs to a person or an organization. */
export interface MailDomainUse {
  kind: "mailbox" | "alias" | "disposable" | "misspelled";
  /** Why, as a sentence. */
  reason: string;
}

const names = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

/** Webmail services and internet providers. Their addresses don't name an employer. */
const MAILBOX_DOMAINS = names(`
  gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com aol.com icloud.com me.com mac.com
  gmx.com inbox.com lycos.com excite.com zoho.com zohomail.com zohomail.eu yandex.com hey.com vivaldi.net mailo.com
  proton.me protonmail.com protonmail.ch pm.me tutanota.com tutanota.de tutamail.com tuta.com tuta.io keemail.me
  fastmail.com fastmail.fm fastmail.net fastmail.co.uk fastmail.nl fastmail.im sent.com imap.cc fea.st 123mail.org
  hushmail.com hush.com hushmail.me mailfence.com runbox.com startmail.com riseup.net disroot.org kolabnow.com cock.li
  airmail.cc mailbox.org soverin.net
  comcast.net earthlink.net mindspring.com juno.com netzero.net netzero.com optonline.net optimum.net windstream.net
  centurylink.net centurytel.net embarqmail.com q.com rcn.com suddenlink.net wowway.com ptd.net cableone.net tds.net
  insightbb.com peoplepc.com zoominternet.net sympatico.ca bell.net telus.net videotron.ca cogeco.ca eastlink.ca
  sasktel.net mymts.net bellnet.ca erols.com
  web.de email.de mail.de gmx.de gmx.net t-online.de freenet.de arcor.de online.de vodafone.de vodafonemail.de
  kabelmail.de unitybox.de alice.de alice-dsl.net o2online.de versanet.de ewetel.net netcologne.de directbox.com
  aon.at a1.net chello.at inode.at utanet.at kabsi.at drei.at bluewin.ch hispeed.ch sunrise.ch swissonline.ch
  hamburg.de bayern-mail.de speed.at
  orange.fr wanadoo.fr free.fr laposte.net sfr.fr neuf.fr club-internet.fr bbox.fr numericable.fr aliceadsl.fr noos.fr
  telenet.be skynet.be proximus.be scarlet.be voo.be pt.lu ziggo.nl kpnmail.nl kpnplanet.nl planet.nl hetnet.nl
  home.nl xs4all.nl upcmail.nl chello.nl quicknet.nl casema.nl zonnet.nl tele2.nl telfort.nl online.nl solcon.nl
  zeelandnet.nl wxs.nl hccnet.nl
  btinternet.com btopenworld.com talk21.com ntlworld.com virginmedia.com virgin.net blueyonder.co.uk talktalk.net
  tiscali.co.uk lineone.net freeserve.co.uk tesco.net fsmail.net btconnect.com
  libero.it virgilio.it iol.it inwind.it blu.it tiscali.it alice.it tim.it tin.it fastwebnet.it email.it
  telefonica.net movistar.es terra.es ono.com wanadoo.es sapo.pt iol.pt clix.pt netcabo.pt mail.telepac.pt telepac.pt
  portugalmail.pt tiscalinet.it mixmail.com
  telia.com bredband.net comhem.se online.no broadpark.no mail.dk stofanet.dk jubii.dk youmail.dk mail.tele.dk
  tdcadsl.dk kolumbus.fi luukku.com suomi24.fi elisanet.fi saunalahti.fi welho.com netti.fi pp.inet.fi sci.fi
  simnet.is inbox.lv apollo.lv inbox.lt mail.ee hot.ee online.ee
  wp.pl o2.pl tlen.pl go2.pl onet.pl onet.eu op.pl vp.pl poczta.onet.pl autograf.pl interia.pl interia.eu poczta.fm
  gazeta.pl neostrada.pl seznam.cz email.cz post.cz centrum.cz volny.cz atlas.cz tiscali.cz quick.cz azet.sk
  centrum.sk zoznam.sk post.sk pobox.sk freemail.hu citromail.hu indamail.hu t-online.hu chello.hu upcmail.hu
  vipmail.hu iol.cz invitel.hu
  mail.ru inbox.ru list.ru bk.ru mail.ua yandex.ru ya.ru yandex.by yandex.kz yandex.ua yandex.com.tr narod.ru
  rambler.ru lenta.ru autorambler.ru myrambler.ru ro.ru ukr.net i.ua ua.fm meta.ua bigmir.net email.ua tut.by
  abv.bg mail.bg dir.bg siol.net net.hr eunet.rs sbb.rs otenet.gr hol.gr forthnet.gr cytanet.com.cy mynet.com
  superonline.com ttmail.com walla.com walla.co.il netvision.net.il bezeqint.net zahav.net.il
  qq.com vip.qq.com foxmail.com 163.com vip.163.com 126.com yeah.net 188.com sina.com sina.cn vip.sina.com sohu.com
  aliyun.com 139.com 189.cn 21cn.com tom.com netvigator.com pchome.com.tw hinet.net msa.hinet.net
  yahoo.co.jp ybb.ne.jp ymail.ne.jp docomo.ne.jp ezweb.ne.jp au.com softbank.ne.jp i.softbank.jp nifty.com
  biglobe.ne.jp ocn.ne.jp so-net.ne.jp excite.co.jp plala.or.jp naver.com hanmail.net daum.net nate.com kakao.com
  korea.com hanmir.com gol.com
  rediffmail.com sify.com indiatimes.com singnet.com.sg
  bigpond.com bigpond.net.au optusnet.com.au iinet.net.au internode.on.net tpg.com.au westnet.com.au adam.com.au
  dodo.com.au ozemail.com.au iprimus.com.au aapt.net.au netspace.net.au xtra.co.nz slingshot.co.nz orcon.net.nz
  clear.net.nz paradise.net.nz bigpond.com.au
  mweb.co.za webmail.co.za telkomsa.net absamail.co.za iafrica.com
  uol.com.br bol.com.br terra.com.br ig.com.br globo.com globomail.com zipmail.com.br superig.com.br terra.com
  arnet.com.ar speedy.com.ar fibertel.com.ar ciudad.com.ar vtr.net cantv.net adinet.com.uy infovia.com.ar
  netizen.com.ar sion.com uolsinectis.com.ar arnetbiz.com.ar argentina.com latinmail.com terra.cl ctcinternet.cl
  entelchile.net 123.cl 123mail.cl tie.cl mi.cl chile.com
`);

/** Mail servers that only serve such mailboxes. Companies at the same provider get other servers. */
const MAILBOX_SERVERS = names(`
  olc.protection.outlook.com mx00.emig.gmx.net mx00.gmx.net mx00.mail.com mail2world.com posteo.de cloudfilter.net
  mta5.am0.yahoodns.net mail.gm0.yahoodns.net mta.mail.yahoo.com
  mx-att.mail.am0.yahoodns.net mx-eu.mail.am0.yahoodns.net mx-rogers.mail.am0.yahoodns.net
`);

/** Services that give out an address in place of the real one and pass the mail on. */
const ALIAS_DOMAINS = names(`
  users.noreply.github.com users.noreply.gitlab.com
  privaterelay.appleid.com duck.com mozmail.com relay.firefox.com
  simplelogin.com simplelogin.co simplelogin.fr slmail.me slmails.com aleeas.com 8alias.com 8shield.net dralias.com
  silomails.com passmail.com passmail.net passinbox.com passfwd.com
  anonaddy.com anonaddy.me addymail.com 33mail.com sneakemail.com burnermail.io erine.email
  guest.booking.com partner.booking.com guest.airbnb.com marketplace.amazon.com members.ebay.com reply.craigslist.org
`);

/** Disposable email services and their mail servers. Each serves up to thousands of domains and adds new ones all the time. */
const DISPOSABLE_SERVICES = names(`
  mailinator.com yopmail.com maildrop.cc dispostable.com fakeinbox.com throwawaymail.com harakirimail.com mailnesia.com
  guerrillamail.com guerrillamail.org guerrillamail.net guerrillamail.info guerrillamail.biz guerrillamail.de
  sharklasers.com grr.la spam4.me spamgourmet.com getnada.com inboxes.com mohmal.com dropmail.me moakt.com
  temp-mail.org wabblywabble.com wallywatts.com temp-mail.io temporary-mail.net 10minutemail.com 10minutemail.net
  generator.email emailfake.com email-fake.com mail-temp.com tempm.com fakemailgenerator.com
  tempr.email discard.email trashmailr.com trashmail.com trashmail.de trash-mail.com muellmail.com papierkorb.me
  tempmail.com tempmail.tw vietxf.com re2buy.com tempmail.cloud tempmail.id.vn tempmail.plus fex.plus tempmail.so
  temp-mail-pro.com cleantempmail.com nukemail.app chatgpt.org.uk tinyhost.shop duckmail.sbs 215.im 1mail.lt
  mail.tm mail.gw mail.td mail.cx catchmail.io mailmomy.com deepmails.org emailqu.com anonymmail.net kuyang.id
`);

/** Names that people often misspell. Shorter ones, such as "aol.com", are one letter away from other companies. */
const OFTEN_MISSPELLED = ["gmail.com", "hotmail.com", "outlook.com", "yahoo.com", "icloud.com", "googlemail.com", "protonmail.com"];
/** Companies that are one letter away from these names. */
const NOT_MISSPELLED = names("grail.com");

/** Recognizes a domain by its name. */
export function knownMailDomain(domain: string): MailDomainUse | null {
  const alias = parentIn(domain, ALIAS_DOMAINS);
  if (alias) return { kind: "alias", reason: `"${alias}" gives out aliases that hide the real address.` };
  if (MAILBOX_DOMAINS.has(domain)) return { kind: "mailbox", reason: `"${domain}" gives out personal mailboxes.` };
  const service = parentIn(domain, DISPOSABLE_SERVICES);
  return service ? { kind: "disposable", reason: `"${service}" is a disposable email service.` } : null;
}

/** Recognizes a domain by its mail servers. */
export function knownMailServer(mxHosts: readonly string[]): MailDomainUse | null {
  for (const host of mxHosts.map((name) => name.toLowerCase())) {
    if (parentIn(host, DISPOSABLE_SERVICES)) return { kind: "disposable", reason: `Its mail server ${host} belongs to a disposable email service.` };
    if (parentIn(host, MAILBOX_SERVERS)) return { kind: "mailbox", reason: `Its mail server ${host} only serves personal mailboxes.` };
  }
  return null;
}

/**
 * Recognizes "gmial.com" and "gmail.cl" as misspelled. Some country names are real, such as "hotmail.nl", so this needs
 * a domain that neither knownMailDomain nor knownMailServer recognizes.
 */
export function misspelledMailDomain(domain: string): MailDomainUse | null {
  if (NOT_MISSPELLED.has(domain) || registeredNames(domain)[0] !== domain) return null;
  const meant = OFTEN_MISSPELLED.find((name) => isOneSlipAway(domain, name) || domain.split(".")[0] === name.split(".")[0]);
  return meant ? { kind: "misspelled", reason: `"${domain}" looks like a misspelling of "${meant}".` } : null;
}

/** One letter is missing, extra or wrong, or two are swapped. The first letter is rarely the wrong one. */
function isOneSlipAway(typed: string, name: string): boolean {
  if (typed[0] !== name[0]) return false;
  let start = 0;
  while (start < name.length && typed[start] === name[start]) start++;
  const typedRest = typed.slice(start);
  const nameRest = name.slice(start);
  return (
    typedRest.slice(1) === nameRest ||
    typedRest === nameRest.slice(1) ||
    typedRest.slice(1) === nameRest.slice(1) ||
    (typedRest.slice(2) === nameRest.slice(2) && typedRest[0] === nameRest[1] && typedRest[1] === nameRest[0])
  );
}

/** The first of these names that a host has or belongs to: "duck.com" for "a.duck.com". */
export function parentIn(host: string, domains: ReadonlySet<string>): string | null {
  const labels = host.split(".");
  return labels.map((_, i) => labels.slice(i).join(".")).find((name) => domains.has(name)) ?? null;
}
