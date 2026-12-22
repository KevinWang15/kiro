import { parseStatusInfo, type AccountRecord } from "./accounts/types.ts";

export function renderPrometheusMetrics(accounts: AccountRecord[]): string {
  const balances = accounts
    .map((account) => ({ account, status: parseStatusInfo(account) }))
    .filter((entry) => (entry.status?.usageLimit || 0) > 0)
    .sort((a, b) => a.account.id - b.account.id);
  const pending = accounts.filter(
    (account) => account.enabled && !balances.some((entry) => entry.account.id === account.id),
  ).length;
  const lines = [
    "# HELP kiro_credits_remaining Remaining Kiro credits across accounts with a valid balance reading.",
    "# TYPE kiro_credits_remaining gauge",
  ];
  if (balances.length) {
    const total = balances.reduce((sum, entry) => sum + entry.status!.remaining, 0);
    lines.push(`kiro_credits_remaining ${total}`);
  }
  lines.push(
    "# HELP kiro_account_credits_remaining Remaining Kiro credits for one account.",
    "# TYPE kiro_account_credits_remaining gauge",
    "# HELP kiro_account_credits_limit Total Kiro credit limit for one account.",
    "# TYPE kiro_account_credits_limit gauge",
  );
  for (const { account, status } of balances) {
    lines.push(
      `kiro_account_credits_remaining{account_id="${account.id}"} ${status!.remaining}`,
      `kiro_account_credits_limit{account_id="${account.id}"} ${status!.usageLimit}`,
    );
  }
  lines.push(
    "# HELP kiro_credit_accounts Number of Kiro accounts by credit-balance reporting state.",
    "# TYPE kiro_credit_accounts gauge",
    `kiro_credit_accounts{state="reporting"} ${balances.length}`,
    `kiro_credit_accounts{state="pending"} ${pending}`,
    "",
  );
  return lines.join("\n");
}
