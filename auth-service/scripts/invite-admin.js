// Create a one-time invite link for an administrator, from the server shell.
// This is how the very first account is created (there is no public sign-up).
//
//   node scripts/invite-admin.js --name "Santhosh"            (role admin)
//   node scripts/invite-admin.js --name "Tom" --role analyst
//
// Share the printed link with the person directly. They open it, enter their
// own email address and choose their own password. Nothing secret is printed
// except the link itself, which works once and expires (INVITE_HOURS).

import { MongoClient } from "mongodb";

import { loadConfig, ROLES } from "../src/config.js";
import { Onboarding } from "../src/onboarding.js";

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : fallback;
}

const name = arg("name");
const role = arg("role", "admin");
if (!name) {
  console.error('Usage: node scripts/invite-admin.js --name "Full Name" [--role admin|manager|analyst]');
  process.exit(2);
}
if (!ROLES.includes(role)) {
  console.error(`Unknown role "${role}". Use one of: ${ROLES.join(", ")}`);
  process.exit(2);
}

const config = loadConfig();
const client = new MongoClient(config.mongodbUri, { serverSelectionTimeoutMS: 5000 });
try {
  await client.connect();
  const onboarding = new Onboarding(client.db(config.authDb), config);
  await onboarding.ensureIndexes();
  const invite = await onboarding.createInvite({ name, role, createdBy: "server-shell" });
  console.log(`Invite for ${invite.name} (${invite.role}), valid until ${invite.expires_at}:`);
  console.log(invite.url);
} finally {
  await client.close();
}
