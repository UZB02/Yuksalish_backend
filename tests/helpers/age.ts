// age-encryption faqat ESM; loyiha CJS, shuning uchun dinamik import
export async function newAgeIdentity(): Promise<{ identity: string; recipient: string }> {
  const age = await import('age-encryption');
  const identity = await age.generateIdentity();
  return { identity, recipient: await age.identityToRecipient(identity) };
}

/** age >= 1.3 `age-keygen` standarti: post-kvant gibrid (`age1pq1...`) */
export async function newHybridAgeIdentity(): Promise<{ identity: string; recipient: string }> {
  const age = await import('age-encryption');
  const identity = await age.generateHybridIdentity();
  return { identity, recipient: await age.identityToRecipient(identity) };
}

export async function ageDecrypt(identity: string, enc: Buffer): Promise<Buffer> {
  const { Decrypter } = await import('age-encryption');
  const d = new Decrypter();
  d.addIdentity(identity);
  return Buffer.from(await d.decrypt(new Uint8Array(enc)));
}
