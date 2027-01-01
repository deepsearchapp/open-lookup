import tls from "node:tls";
import type { EvidenceReceipt } from "../types.js";
import { nowIso } from "./http.js";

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
    const socket = tls.connect({ host, port: 443, servername: host, ca: publicAuthorities, rejectUnauthorized: true }, () => {
      resolve(socket.getPeerCertificate());
      socket.destroy();
    });
    const stop = () => socket.destroy(new Error("aborted"));
    const timer = setTimeout(() => socket.destroy(new Error("no answer in time")), timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // Node.js can add advice about trusting more authorities, which doesn't help here.
      const [problem] = error.message.split("; if");
      reject(new Error(error.code === "ERR_TLS_CERT_ALTNAME_INVALID" ? "certificate is for another host" : problem || error.code));
    });
    socket.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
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
