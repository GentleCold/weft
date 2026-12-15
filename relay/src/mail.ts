import { connect } from "cloudflare:sockets";

export interface Mail {
  SMTP_HOST: string;
  SMTP_PORT?: string;
  SMTP_USER: string;
  SMTP_PASSWORD: string;
  SMTP_FROM: string;
  WEFT_VERIFY_EMAIL: string;
}

const address = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

export function ready(env: Mail): boolean {
  return !!(env.SMTP_USER && env.SMTP_PASSWORD && /^[\w.-]+$/.test(env.SMTP_HOST) &&
    address.test(env.SMTP_FROM) && address.test(env.WEFT_VERIFY_EMAIL));
}

/** Implicit TLS only. The SMTP peer, sender and recipient are all deployment
 *  secrets. Nothing supplied by the joining device goes into the envelope. */
export async function mail(env: Mail, otp: string): Promise<void> {
  if (!ready(env) || !/^\d{8}$/.test(otp)) throw new Error("invalid email settings");
  const socket = connect({ hostname: env.SMTP_HOST, port: Number(env.SMTP_PORT || 465) }, { secureTransport: "on", allowHalfOpen: false });
  const deadline = setTimeout(() => { void socket.close().catch(() => {}); }, 12000);
  const input = socket.readable.getReader();
  const output = socket.writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const expect = async (code: number, text?: string) => {
    if (text) await output.write(encoder.encode(text + "\r\n"));
    for (let count = 0; count < 64; count++) {
      while (!buffer.includes("\n")) {
        const next = await input.read();
        if (next.done || buffer.length > 8192) throw new Error("incomplete SMTP reply");
        buffer += decoder.decode(next.value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.startsWith(code + " ")) return;
      if (!line.startsWith(code + "-")) throw new Error("SMTP refused the request");
    }
    throw new Error("long SMTP reply");
  };
  try {
    await expect(220);
    await expect(250, "EHLO weft.invalid");
    const auth = encoder.encode("\0" + env.SMTP_USER + "\0" + env.SMTP_PASSWORD);
    await expect(235, "AUTH PLAIN " + btoa(String.fromCharCode(...auth)));
    await expect(250, "MAIL FROM:<" + env.SMTP_FROM + ">");
    await expect(250, "RCPT TO:<" + env.WEFT_VERIFY_EMAIL + ">");
    await expect(354, "DATA");
    await expect(250, [
      "From: Weft <" + env.SMTP_FROM + ">", "To: " + env.WEFT_VERIFY_EMAIL,
      "Date: " + new Date().toUTCString(), "Subject: Weft verification code",
      "Content-Type: text/plain; charset=utf-8", "",
      "Use " + otp + " to pair a new Weft device. It expires in five minutes.",
      "If you did not request this, ignore this email. Do not share the code.", ".",
    ].join("\r\n"));
  } finally {
    clearTimeout(deadline);
    await socket.close().catch(() => {});
  }
}
