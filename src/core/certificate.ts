import type { ClientRequest } from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { EvidenceReceipt } from "../types.js";
import { BlockedError, nowIso, proxyRefusal } from "./http.js";
import { usesProxy } from "./proxy.js";

/** The agent of Node.js knows the proxy and the hosts that don't need it. Nothing is sent over the connection. */
function connectThroughProxy(options: https.RequestOptions, onConnect: (socket: tls.TLSSocket) => void): ClientRequest {
  const agent = new https.Agent({ proxyEnv: process.env } as https.AgentOptions);
  return https.request({ ...options, agent }).once("socket", (connected) => {
    const socket = connected as tls.TLSSocket;
    if (socket.authorized) onConnect(socket);
    else socket.once("secureConnect", () => onConnect(socket));
  });
}

export interface CertificateHolder {
  organization: string;
  /** Two-letter code of the organization's country. */
  country: string | null;
}

/**
 * Connects to a website and reads who its certificate was issued to. Certificate authorities check an organization
 * before they name it, but most certificates only name the domain, and then the holder is null.
 * Fails without a connection, if the certificate isn't valid for this host, or if no public authority issued it:
 * networks that inspect encrypted traffic put their own certificate, and sometimes their own name, in front of websites.
 */
export async function readCertificate(
  host: string,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ holder: CertificateHolder | null; receipt: Omit<EvidenceReceipt, "id"> }> {
  const { subject, fingerprint256 } = await new Promise<tls.PeerCertificate>((resolve, reject) => {
    signal?.throwIfAborted();
    const publicAuthorities = [...tls.rootCertificates];
    const options = { host, port: 443, servername: host, ca: publicAuthorities, rejectUnauthorized: true };
    const read = (socket: tls.TLSSocket) => {
      resolve(socket.getPeerCertificate());
      connection.destroy();
    };
    const connection = usesProxy() ? connectThroughProxy(options, read) : tls.connect(options, () => read(connection as tls.TLSSocket));
    const stop = (problem: string) => {
      // A request says nothing about its end as long as the proxy hasn't answered.
      reject(new Error(problem));
      connection.destroy();
    };
    const abort = () => stop("aborted");
    const timer = setTimeout(stop, timeoutMs, "no answer in time");
    signal?.addEventListener("abort", abort, { once: true });
    connection.on("error", (error: NodeJS.ErrnoException) => {
      const status = proxyRefusal(error);
      if (status) return reject(status === 403 ? new BlockedError(host) : new Error(`the proxy answered HTTP ${status}`));
      // Node.js can add advice about trusting more authorities, which doesn't help here.
      const [problem] = error.message.split("; if");
      reject(new Error(error.code === "ERR_TLS_CERT_ALTNAME_INVALID" ? "certificate is for another host" : problem || error.code));
    });
    connection.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  });
  const [organization, country] = [subject.O, subject.C].map((value) => [value].flat()[0]?.trim() || null);
  return {
    holder: organization ? { organization, country: country ?? null } : null,
    receipt: {
      source: "tls-certificate",
      url: `https://${host}/`,
      fetchedAt: nowIso(),
      method: "tls",
      sha256: fingerprint256.replaceAll(":", "").toLowerCase(),
      confidence: "verified",
      excerpt: organization ? `Certificate issued to ${organization}${country ? ` (${country})` : ""}` : "Certificate names no organization",
    },
  };
}
