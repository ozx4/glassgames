// Windows executables (PE files): take an Authenticode signature off.
//
// The official node.exe is signed by the Node.js project, and the signature's certificate table sits at the end of the
// file. Building the single executable adds a section where the file used to end, so the old table is left pointing
// into the new section: Windows sees a broken signature, and jsign refuses to sign ("The certificate table isn't at
// the end of the file"). Stripping the signature from the base first leaves a clean file for Drycraf's own.
import fs from "node:fs";

/** The security data directory's file offset (entry 4 of the optional header's data directories), or throws. */
function securityEntry(b: Buffer): number {
  if (b.length < 0x40 || b.toString("latin1", 0, 2) !== "MZ") throw new Error("not a Windows executable (no MZ header)");
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("not a Windows executable (no PE header)");
  const magic = b.readUInt16LE(pe + 24);
  const dirs = pe + 24 + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : NaN);
  if (!Number.isFinite(dirs)) throw new Error("unknown PE optional header");
  const count = b.readUInt32LE(dirs - 4);
  if (count < 5 || dirs + 5 * 8 > b.length) throw new Error("PE file has no security directory slot");
  return dirs + 4 * 8;
}

/** The signature's place in the file, or undefined when the file has none. */
export function signatureOf(b: Buffer): { offset: number; size: number } | undefined {
  const e = securityEntry(b);
  const offset = b.readUInt32LE(e);
  const size = b.readUInt32LE(e + 4);
  return offset === 0 && size === 0 ? undefined : { offset, size };
}

/**
 * The file without its Authenticode signature: the security directory zeroed and the certificate table cut off. Only
 * a table at the very end of the file is cut (where signing puts it); anything else is refused rather than guessed at.
 */
export function stripSignature(b: Buffer): Buffer {
  const sig = signatureOf(b);
  if (!sig) return b;
  // The table is 8-byte aligned; the file may end with that padding.
  const end = sig.offset + sig.size;
  // Never inside the headers: a table there would cut the file to nothing useful.
  if (sig.offset < securityEntry(b) + 8 || sig.offset > b.length || end > b.length || b.length - end > 7) throw new Error("the certificate table isn't at the end of the file: not a file this can strip");
  const out = Buffer.from(b.subarray(0, sig.offset));
  const e = securityEntry(out);
  out.writeUInt32LE(0, e);
  out.writeUInt32LE(0, e + 4);
  return out;
}

/** Strip `from`'s signature into `to`. */
export function stripSignatureFile(from: string, to: string): void {
  fs.writeFileSync(to, stripSignature(fs.readFileSync(from)), { mode: 0o755 });
}
