import { detectLookupKind, isHandle, type DetectionResult } from "../core/detect.js";
import type { LookupOptions, LookupResult } from "../types.js";
import { lookupAddress } from "./address.js";
import { lookupCompany } from "./company.js";
import { lookupDomain } from "./domain.js";
import { lookupEmail } from "./email.js";
import { lookupHandle } from "./handle.js";
import { lookupPhone } from "./phone.js";
import { lookupPhoto } from "./photo.js";
import { lookupVin } from "./vin.js";

export interface AutoLookupResult {
  detection: DetectionResult;
  result: LookupResult<unknown>;
}

export async function lookupAuto(
  rawInput: string,
  options: LookupOptions & { defaultCountry?: string } = {},
): Promise<AutoLookupResult> {
  const detection = detectLookupKind(rawInput);
  let result: LookupResult<unknown>;

  switch (detection.kind) {
    case "photo":
      result = await lookupPhoto(detection.normalized, options);
      break;
    case "email":
      result = await lookupEmail(detection.normalized, options);
      break;
    case "handle":
      result = await lookupHandle(detection.normalized, options);
      break;
    case "vin":
      result = await lookupVin(detection.normalized, options);
      break;
    case "phone":
      result = await lookupPhone(detection.normalized, {
        ...options,
        defaultCountry: options.defaultCountry,
      });
      break;
    case "domain":
      result = await lookupDomain(detection.normalized, options);
      break;
    case "address":
      result = await lookupAddress(detection.normalized, options);
      break;
    case "company":
      result = await lookupCompany(detection.normalized, options);
      if (result.status === "not_found" && isHandle(detection.normalized)) {
        const profiles = await lookupHandle(detection.normalized, options);
        if (profiles.status === "ok") {
          return {
            detection: {
              kind: "handle",
              normalized: detection.normalized,
              confidence: 0.6,
              reason: "No company matched, but public profiles use this name.",
            },
            result: profiles,
          };
        }
      }
      break;
  }

  return { detection, result };
}
