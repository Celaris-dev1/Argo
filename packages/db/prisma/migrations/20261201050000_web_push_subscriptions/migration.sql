-- Additive: older releases never read or write this table.
CREATE TABLE "web_push_subscriptions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_push_subscriptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_push_subscriptions_digest_key" ON "web_push_subscriptions"("digest");
CREATE INDEX "web_push_subscriptions_userId_idx" ON "web_push_subscriptions"("userId");

ALTER TABLE "web_push_subscriptions" ADD CONSTRAINT "web_push_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_push_subscriptions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY web_push_subscriptions_system ON "web_push_subscriptions"
  USING (current_setting('app.rls_bypass', true) = 'on');
