export const profileActionMessages = {
  "accounts.profileNickname": "Nickname (optional)",
  "accounts.profileOptions": "More options",
  "accounts.profileFolder": "Sign-in folder on the Host",
  "accounts.profileAddFolder": "Add and check sign-in",
  "accounts.profileRemove": "Remove account",
  "accounts.profileDeleteLocal":
    "This deletes the sign-in saved by Ramulus and local data in the folder below. It keeps your account with the provider.",
  "accounts.profileAction.checkOriginal":
    "A login change is still unconfirmed. Check receipt {id} in Accounts & models.",
  "accounts.profileAction.awaitingReceipt": "Result pending",
  "accounts.profileAction.receiptRejected": "The Host rejected the request before it ran. The login was unchanged.",
  "accounts.profileAction.receiptObserved":
    "The Host verified the change at the time. Check the login separately to see who is signed in now.",
  "accounts.profileAction.receiptLocal":
    "The Host verified a local disconnect only. The upstream account was not signed out.",
  "accounts.profileAction.receiptMismatch":
    "The original result differed from the request. Check the login before changing it again.",
  "accounts.profileAction.stopTracking": "Stop tracking on this device",
  "accounts.profileAction.stopBody":
    "Check the login in the original location first. The outcome is still unknown. Removing this reminder will allow another change. It won’t confirm, undo or repeat the original action.",
  "accounts.profileAction.sharedLogout":
    "Sign out {account} on {host}? This also signs out other CLI tools using the shared login.",
  "accounts.profileAction.profileLogout":
    "Sign out {account} for “{profile}” on {host}? This affects all chats and tools using this sign-in.",
  "accounts.profileAction.sharedLogin":
    "Changing accounts may affect other chats and CLI tools using this Host’s shared login.",
  "accounts.profileAction.replaceProfile":
    "Changing the sign-in affects chats and pools using this account. The account will be available once verified.",
  "accounts.profileAction.boundLogin":
    "A native sign-in can replace the default credential and change the shared login for other chats and CLI tools on this Host.",
  "accounts.profileAction.pool": "Account pool · {name}",
  "accounts.profileAction.invalid": "Sign-in no longer valid",
  "accounts.profileAction.otherSignIn": "Open Sign-in options and choose this account when signing in.",
  "accounts.profileAction.methods": "Sign-in options",
  "accounts.profileAction.unknown": "The Host couldn’t confirm the change. Check the login before trying again.",
  "accounts.profileAction.mismatch": "The Host read back {account}. Check the login before changing it again.",
  "accounts.profileAction.undo": "Undo import",
  "accounts.profileAction.undoBody":
    "Restore the previous login files in “{profile}”? Review the account before sending again.",
  "accounts.profileAction.overwrite": "Replace the login in “{profile}”?",
  "accounts.profileAction.impact":
    "Bindings {bindings, number} · Pools {pools, number} · Conversations {conversations, number}. This account will pause until the new sign-in is verified.",
  "accounts.profileAction.switchProfile":
    "Switch “{profile}” from {from} to {to}? This affects all chats using this sign-in.",
  "accounts.profileAction.switched": "Switched to {account}",
  "accounts.profileAction.disconnected": "Disconnected Magpie for {name} on this Host. The CLI is still signed in.",
  "accounts.profileAction.changed": "The selected login changed. Review the current account before trying again.",
  "accounts.profileAction.pending": "Check this login before using it.",
  "accounts.profileAction.hostUpdate": "Update the Host before changing this login.",
} as const;
