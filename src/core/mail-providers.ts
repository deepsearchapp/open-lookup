/**
 * Who runs these mail servers. "*" stands for a part that differs.
 * Mailboxes come before filters and forwarders, because a domain can list both.
 */
const MAIL_SERVERS: Record<string, string> = {
  Gmail: "gmail-smtp-in.l.google.com",
  "Google Workspace": "google.com googlemail.com",
  "Outlook.com": "olc.protection.outlook.com",
  "Microsoft 365": "outlook.com mx.microsoft outlook.de partner.outlook.cn office365.us",
  "iCloud Mail": "icloud.com",
  "Proton Mail": "protonmail.ch",
  Tuta: "tutanota.de",
  Fastmail: "messagingengine.com",
  "mailbox.org": "mailbox.org",
  Migadu: "migadu.com",
  "Zoho Mail": "zoho.com zoho.eu zoho.in zoho.com.au zoho.jp zohocloud.ca zoho.sa zoho.com.cn",
  Titan: "titan.email",
  "Rackspace Email": "emailsrvr.com",
  "Namecheap Private Email": "privateemail.com",
  "OpenSRS Hosted Email": "hostedemail.com",
  "Yandex Mail": "yandex.net yandex.ru",
  "Mail.ru": "mail.ru",
  "Seznam Email": "seznam.cz",
  "Tencent Exmail": "mxbiz1.qq.com mxbiz2.qq.com mxbiz.vip.qq.com",
  "QQ Mail": "qq.com",
  "Alibaba Mail": "mxhichina.com qiye.aliyun.com sg.aliyun.com mail.aliyun.com",
  "NetEase Mail": "netease.com ym.163.com qiye.163.com",
  Feishu: "feishu.cn",
  Lark: "larksuite.com",

  IONOS: "ionos.de ionos.com ionos.es ionos.fr ionos.co.uk ionos.it ionos.mx 1and1.com 1and1.co.uk 1and1.es 1and1.fr kundenserver.de schlund.de",
  OVHcloud: "ovh.net",
  Hostinger: "hostinger.com",
  GoDaddy: "secureserver.net",
  SiteGround: "mailspamprotection.com",
  Hetzner: "your-server.de",
  STRATO: "rzone.de",
  "ALL-INKL": "kasserver.com",
  DomainFactory: "ispgateway.de",
  mittwald: "agenturserver.de",
  "united-domains": "udag.de",
  Jimdo: "jimdo.com",
  easyname: "easyname.eu",
  Hostpoint: "hostpoint.ch",
  Infomaniak: "infomaniak.ch",
  Gandi: "gandi.net",
  Combell: "mailprotect.be",
  "one.com": "one.com",
  Loopia: "loopia.se",
  "Simply.com": "simply.com",
  Domeneshop: "domeneshop.no",
  Arsys: "serviciodecorreo.es",
  "Register.it": "register.it",
  Forpsi: "forpsi.com",
  VEDOS: "wedos.net",
  "home.pl": "home.pl",
  dhosting: "dpoczta.pl",
  Locaweb: "locaweb.com.br",

  Mimecast: "mimecast.com mimecast.co.za",
  Proofpoint: "pphosted.com gpphosted.com",
  "Proofpoint Essentials": "ppe-hosted.com",
  "Cisco Secure Email": "iphmx.com",
  Barracuda: "barracudanetworks.com",
  Hornetsecurity: "hornetsecurity.com",
  "Trend Micro Email Security": "trendmicro.com trendmicro.eu",
  "Sophos Email": "sophos.com",
  "Symantec Email Security.cloud": "messagelabs.com",
  "Cloudflare Email Security": "cf-emailsecurity.net mxrecord.io mxrecord.mx area1.cloudflare.net",
  "IIJ Secure MX": "securemx.jp",
  Mailinblack: "mailinblack.com",
  MailChannels: "mailchannels.net",
  SpamExperts: "spamexperts.com",

  "Cloudflare Email Routing": "cloudflare.net",
  "Namecheap Email Forwarding": "registrar-servers.com",
  "Forward Email": "forwardemail.net",
  ImprovMX: "improvmx.com",
  Mailgun: "mailgun.org",
  "Amazon SES or WorkMail": "inbound-smtp.*.amazonaws.com amazonses.com",
};

const PROVIDERS = Object.entries(MAIL_SERVERS).map(([provider, servers]) => {
  const names = servers.replaceAll(".", "\\.").replaceAll("*", "[^.]+").replaceAll(" ", "|");
  return { provider, runs: new RegExp(`(?:^|\\.)(?:${names})\\.?$`, "i") };
});

/** The service that receives a domain's mail, by the names of its mail servers. Null if it isn't a known one. */
export function inferMailProvider(mxHosts: string[]): string | null {
  return PROVIDERS.find(({ runs }) => mxHosts.some((host) => runs.test(host)))?.provider ?? null;
}
