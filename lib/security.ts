import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hash(password: string) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
}
export function verify(password: string, digest: string) {
  try {
    const [salt, key] = digest.split(":");
    return timingSafeEqual(Buffer.from(key, "hex"), scryptSync(password, salt, 64));
  } catch {
    return false;
  }
}
