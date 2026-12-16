CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "AuthSession_userId_idx" ON "AuthSession"("userId");
CREATE INDEX "AuthSession_expiresAt_idx" ON "AuthSession"("expiresAt");

CREATE TABLE "AuthLoginWindow" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "attempts" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "AuthLoginWindow_expiresAt_idx" ON "AuthLoginWindow"("expiresAt");

-- Keep revocation atomic even for future password reset jobs and direct maintenance.
CREATE FUNCTION revoke_changed_user_sessions() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    DELETE FROM "AuthSession" WHERE "userId" = NEW."id";
    RETURN NEW;
END;
$$;

CREATE TRIGGER "User_revoke_auth_sessions"
AFTER UPDATE OF "passwordHash", "status" ON "User"
FOR EACH ROW
WHEN (OLD."passwordHash" IS DISTINCT FROM NEW."passwordHash"
   OR OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION revoke_changed_user_sessions();
