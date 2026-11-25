-- An app key's encrypted copy, so Subsonic token login (t = md5(key + s)) can be checked.
-- Keys made before this stay NULL: only their SHA-256 hash exists, which cannot be turned back into the key.
ALTER TABLE "ApiKey" ADD COLUMN "keyEncrypted" TEXT;
