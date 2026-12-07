// Sends sign-in codes by email (SMTP, e.g. Gmail with an app password).
//
// Without SMTP settings, and only outside production, the code is printed in
// this service's console so local testing works. In production a missing SMTP
// configuration stops the service at start (see loadConfig).

import nodemailer from "nodemailer";

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// Logs in to the SMTP server once (sends nothing). Returns null when it works,
// otherwise the reason, so the service can stop offering emailed codes instead
// of telling people a code is on its way when it can never arrive.
export async function checkSmtp(smtp) {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    requireTLS: smtp.port !== 465,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
  });
  try {
    await transport.verify();
    return null;
  } catch (error) {
    return error?.message?.split("\n")[0] || String(error);
  } finally {
    transport.close();
  }
}

export function createMailer(config) {
  if (config.sendMail) return config.sendMail; // tests inject a fake
  const smtp = config.smtp;
  if (!smtp) {
    return async ({ to, code }) => {
      console.log(`[dev email] sign-in code for ${to}: ${code}  (set SMTP_* in auth-service/.env to send real emails)`);
    };
  }
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    requireTLS: smtp.port !== 465,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  return async ({ to, code, minutes }) => {
    const appName = "Queryable Chatbot";
    await transport.sendMail({
      from: smtp.from,
      to,
      subject: `${code} is your ${appName} sign-in code`,
      text: `Your ${appName} sign-in code is ${code}.\n\nIt expires in ${minutes} minutes. If you didn't try to sign in, change your password.`,
      html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:420px;margin:auto;padding:24px;color:#16181d">
<p style="margin:0 0 6px;font-size:15px;font-weight:700">${escapeHtml(appName)}</p>
<p style="margin:0 0 18px;color:#5b616e">Your sign-in code</p>
<p style="margin:0 0 18px;font-size:32px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p>
<p style="margin:0;color:#5b616e;font-size:13px">It expires in ${Number(minutes)} minutes. If you didn't try to sign in, change your password.</p></div>`,
    });
  };
}
