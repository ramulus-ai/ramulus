export const vaultMessages = {
  "accounts.vaultProtected": "Vault reads and writes are paused",
  "accounts.vaultProtectedHint":
    "Check that the Host can read the original file and key. Sign-ins, tasks and services using this vault are paused.",
  "accounts.vaultRecheck": "Recheck",
  "accounts.vaultRestore": "Restore matching backup",
  "accounts.vaultRestoreHint":
    "Use the encrypted backup on this Host that matches the current database commit. A damaged original will be kept separately.",
  "accounts.vaultAffected": "View affected credentials",
  "accounts.vaultRecovered": "The vault is available again",
  "accounts.vaultReviewRequired": "Update the Host and review this credential and its references again.",
  "accounts.vaultDependency.session": "Conversation or native session",
  "accounts.vaultDependency.running": "Running task",
  "accounts.vaultDependency.webhook": "Incoming webhook",
  "accounts.vaultDependency.notification": "Outbound notification",
  "accounts.vaultReleaseFirst": "Release these references before removing the credential. {items}",
  "accounts.vaultChecking": "Checking the vault…",
  "accounts.vaultUnconfirmed": "Verification could not be confirmed. Review the saved credential.",
} as const;
