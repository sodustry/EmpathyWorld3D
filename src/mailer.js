import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

/**
 * メール送信。
 * - SMTP_HOST が設定されていれば SMTP で送信する。
 * - 未設定（開発時）は data/mail-outbox/ に .eml を保存し、本文をコンソールに表示する。
 * - テストでは config.mailTransport に { send(message) } を渡して差し替える。
 */
export function createMailer(config) {
  if (config.mailTransport) return config.mailTransport;

  if (config.smtp.host) {
    const transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
    return {
      async send(message) {
        await transport.sendMail({ from: config.mailFrom, ...message });
      },
    };
  }

  const outbox = path.join(config.dataDir, 'mail-outbox');
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  return {
    async send(message) {
      const info = await transport.sendMail({ from: config.mailFrom, ...message });
      fs.mkdirSync(outbox, { recursive: true });
      const file = path.join(outbox, `${new Date().toISOString().replace(/[:.]/g, '-')}.eml`);
      fs.writeFileSync(file, info.message);
      console.log(`[開発用メール] 宛先: ${message.to} / 件名: ${message.subject}\n${message.text}\n（保存先: ${file}）`);
    },
  };
}

function footer(config) {
  return `\n\n--\n${config.siteName}\n${config.baseUrl}\nこのメールに心当たりがない場合は、破棄してください。お問い合わせ: ${config.contactEmail}`;
}

export function verificationMail(config, { to, name, url }) {
  return {
    to,
    subject: `【${config.siteName}】メールアドレスの確認`,
    text: `${name} さん\n\n${config.siteName} へのご登録ありがとうございます。\n次のリンクを開いて、メールアドレスの確認を完了してください。確認が済むとモデルを投稿できるようになります。\n\n${url}\n\nこのリンクの有効期限は24時間です。${footer(config)}`,
  };
}

export function passwordResetMail(config, { to, name, url }) {
  return {
    to,
    subject: `【${config.siteName}】パスワードの再設定`,
    text: `${name} さん\n\nパスワード再設定のご依頼を受け付けました。\n次のリンクを開いて、新しいパスワードを設定してください。\n\n${url}\n\nこのリンクの有効期限は1時間で、1回だけ使えます。\nご依頼に心当たりがない場合は、このメールを破棄してください。パスワードは変更されません。${footer(config)}`,
  };
}

export function passwordChangedMail(config, { to, name }) {
  return {
    to,
    subject: `【${config.siteName}】パスワードが変更されました`,
    text: `${name} さん\n\nあなたのアカウントのパスワードが変更されました。\n心当たりがない場合は、すぐに「パスワードを忘れた方」から再設定し、お問い合わせください。${footer(config)}`,
  };
}
