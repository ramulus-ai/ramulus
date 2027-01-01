export const cloudLifecycleMessages = {
  "cloudLifecycle.deleteTarget": "Delete {account} from {service}",
  "cloudLifecycle.changed": "The account or Host connection changed. Review it before continuing.",
  "cloudLifecycle.verifyFailed": "Could not verify this account. Check your connection and sign in again.",
  "cloudLifecycle.deletePending":
    "Deletion is unconfirmed. Check the original account with the service before taking another action.",
  "cloudLifecycle.bindingUnavailable": "Check the account in the local Host app to manage this connection.",
  "cloudLifecycle.aliasLabel": "Account alias",
  "cloudLifecycle.aliasOptional": "Account alias (optional)",
  "cloudLifecycle.aliasHint": "Saved for this account. Enable Host alias sync and uploads to share it across devices.",
  "cloudLifecycle.endTitle": "End pairing with {name}?",
  "cloudLifecycle.notSent":
    "This device saved the pairing but never sent the request. End it before starting a new pairing.",
  "cloudLifecycle.notIssued":
    "The Host declined this request before granting access. Check the signed-in account before connecting again.",
  "cloudLifecycle.endPairing": "End pairing",
  "cloudLifecycle.unissued": "No access was granted. Choose Connect to review this pairing.",
  "cloudLifecycle.meshEnded": "The Host did not grant access. Check the account before syncing peers again.",
  "cloudLifecycle.ended": "Pairing ended. Choose Connect to start a new pairing.",
  "cloudLifecycle.inactive": "This grant expired or was revoked. Request a new invitation from the Host.",
  "cloudLifecycle.storage": "Check available device storage before syncing again.",
  "cloudLifecycle.recover":
    "Pairing is unconfirmed. Choose Connect again to check the original device. If access expired or was revoked, request a new invitation.",
  "cloudLifecycle.outcome":
    "This device {local, select, confirmed {signed out} unknown {needs a check} other {unchanged}} · Host {host, select, confirmed {unbound} unknown {needs a check} other {unchanged}} · Cloud {cloud, select, confirmed {confirmed} unknown {needs a check} other {unchanged}} · Directory {directory, select, confirmed {removed} unknown {needs a check} other {no removal requested}}",
} as const;
