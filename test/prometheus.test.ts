import test from "node:test";
import assert from "node:assert/strict";
import { AppDatabase } from "../src/db.ts";
import { AccountRepository } from "../src/accounts/repository.ts";
import { renderPrometheusMetrics } from "../src/prometheus.ts";

test("Prometheus metrics expose pool and per-account credit balances", (t) => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const accounts = new AccountRepository(database);
  const first = accounts.create({ credentials: { accessToken: "first" } });
  const second = accounts.create({ credentials: { accessToken: "second" } });
  const pending = accounts.create({ credentials: { accessToken: "pending" } });
  const paused = accounts.create({ credentials: { accessToken: "paused" } });
  accounts.update(paused.id, { enabled: false });
  accounts.updateStatusInfo(first.id, {
    subscriptionTitle: "Kiro Pro",
    currentUsage: 250,
    usageLimit: 1000,
    remaining: 750,
    usagePercentage: 25,
    nextResetAt: null,
    lastCheckedAt: new Date().toISOString(),
  });
  accounts.updateStatusInfo(second.id, {
    subscriptionTitle: "Kiro Pro",
    currentUsage: 9750,
    usageLimit: 10000,
    remaining: 250,
    usagePercentage: 97.5,
    nextResetAt: null,
    lastCheckedAt: new Date().toISOString(),
  });

  const text = renderPrometheusMetrics(accounts.list());
  assert.match(text, /# TYPE kiro_credits_remaining gauge\nkiro_credits_remaining 1000\n/);
  assert.match(text, new RegExp(`kiro_account_credits_remaining\\{account_id="${first.id}"\\} 750`));
  assert.match(text, new RegExp(`kiro_account_credits_limit\\{account_id="${second.id}"\\} 10000`));
  assert.match(text, /kiro_credit_accounts\{state="reporting"\} 2/);
  assert.match(text, /kiro_credit_accounts\{state="pending"\} 1/);
  assert.ok(pending.enabled);
});

test("Prometheus metrics omit an unknown pool total instead of reporting zero", (t) => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const accounts = new AccountRepository(database);
  accounts.create({ credentials: { accessToken: "pending" } });

  const text = renderPrometheusMetrics(accounts.list());
  assert.doesNotMatch(text, /^kiro_credits_remaining /m);
  assert.match(text, /kiro_credit_accounts\{state="reporting"\} 0/);
  assert.match(text, /kiro_credit_accounts\{state="pending"\} 1/);
});
