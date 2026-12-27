import net from "node:net"
import tls from "node:tls"
import type { Logger } from "@logtape/logtape"
import type { AuthEmailSender } from "./adapter.ts"

export interface SmtpConfig {
    host: string
    port: number
    secure: boolean
    user: string
    password: string
    fromEmail: string
    fromName: string
}

const SMTP_TIMEOUT_MS = 12_000

function formatAddress(email: string, name?: string): string {
    const cleanEmail = email.replace(/[\r\n<>]/g, "").trim()
    if (!name?.trim()) return `<${cleanEmail}>`
    const cleanName = name.replace(/[\r\n"]/g, "").trim()
    return `"${cleanName}" <${cleanEmail}>`
}

function dotStuff(body: string): string {
    return body.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..")
}

function buildMimeMessage(opts: {
    fromEmail: string
    fromName: string
    to: string
    subject: string
    text: string
    html?: string
}): string {
    const baseHeaders = [
        `From: ${formatAddress(opts.fromEmail, opts.fromName)}`,
        `To: ${formatAddress(opts.to)}`,
        `Subject: =?UTF-8?B?${Buffer.from(opts.subject, "utf8").toString("base64")}?=`,
        `Date: ${new Date().toUTCString()}`,
        `MIME-Version: 1.0`,
    ]
    if (!opts.html) {
        return [
            ...baseHeaders,
            `Content-Type: text/plain; charset=utf-8`,
            `Content-Transfer-Encoding: 8bit`,
            ``,
            dotStuff(opts.text),
            ``,
        ].join("\r\n")
    }
    const boundary = `----=_Eleuthia_${Date.now().toString(36)}`
    return [
        ...baseHeaders,
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        ``,
        `--${boundary}`,
        `Content-Type: text/plain; charset=utf-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        dotStuff(opts.text),
        ``,
        `--${boundary}`,
        `Content-Type: text/html; charset=utf-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        dotStuff(opts.html),
        ``,
        `--${boundary}--`,
        ``,
    ].join("\r\n")
}

class SmtpSocketClient {
    private buffer = ""
    private pending: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null
    private socket: net.Socket | tls.TLSSocket

    constructor(socket: net.Socket | tls.TLSSocket) {
        this.socket = socket
        this.attachListeners()
    }

    private attachListeners(): void {
        this.socket.setTimeout(SMTP_TIMEOUT_MS, () => {
            this.failPending(new Error("SMTP connection timed out"))
            this.socket.destroy()
        })
        this.socket.on("data", (chunk: Buffer) => {
            this.buffer += chunk.toString("utf8")
            this.flushLines()
        })
        this.socket.on("error", (err) => this.failPending(err))
        this.socket.on("close", () => this.failPending(new Error("SMTP connection closed unexpectedly")))
    }

    private failPending(err: Error): void {
        if (this.pending) {
            const p = this.pending
            this.pending = null
            p.reject(err)
        }
    }

    private flushLines(): void {
        if (!this.pending) return
        const lines = this.buffer.split(/\r?\n/)
        let acc = ""
        for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i]!
            acc += (acc ? "\n" : "") + line
            if (/^\d{3} /.test(line)) {
                this.buffer = lines.slice(i + 1).join("\r\n")
                const p = this.pending
                this.pending = null
                p.resolve(acc)
                return
            }
        }
    }

    readResponse(): Promise<string> {
        return new Promise((resolve, reject) => {
            this.pending = { resolve, reject }
            this.flushLines()
        })
    }

    async command(cmd: string, expectedPrefixes: string[]): Promise<string> {
        const respPromise = this.readResponse()
        this.socket.write(`${cmd}\r\n`)
        const resp = await respPromise
        const lastLine = resp.split("\n").at(-1) ?? ""
        if (!expectedPrefixes.some((p) => lastLine.startsWith(p))) {
            throw new Error(`SMTP error on "${cmd.split(" ")[0]}": ${lastLine}`)
        }
        return resp
    }

    async upgradeToTls(servername: string): Promise<void> {
        this.socket.removeAllListeners("data")
        this.socket.removeAllListeners("error")
        this.socket.removeAllListeners("close")
        this.buffer = ""

        this.socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
            const tlsSock = tls.connect(
                { socket: this.socket, servername, rejectUnauthorized: true },
                () => resolve(tlsSock),
            )
            tlsSock.once("error", reject)
        })
        this.attachListeners()
    }

    close(): void {
        this.socket.end()
    }
}

export async function sendSmtpMail(
    config: SmtpConfig,
    message: { to: string; subject: string; text: string; html?: string },
): Promise<void> {
    const rawSocket = config.secure
        ? await new Promise<tls.TLSSocket>((resolve, reject) => {
              const s = tls.connect(
                  { host: config.host, port: config.port, servername: config.host, rejectUnauthorized: true },
                  () => resolve(s),
              )
              s.once("error", reject)
          })
        : await new Promise<net.Socket>((resolve, reject) => {
              const s = net.connect({ host: config.host, port: config.port }, () => resolve(s))
              s.once("error", reject)
          })

    const client = new SmtpSocketClient(rawSocket)
    try {
        const greeting = await client.readResponse()
        if (!greeting.startsWith("220")) {
            throw new Error(`Unexpected SMTP greeting: ${greeting}`)
        }

        let ehlo = await client.command("EHLO eleuthia.local", ["250"])
        if (!config.secure && /STARTTLS/i.test(ehlo)) {
            await client.command("STARTTLS", ["220"])
            await client.upgradeToTls(config.host)
            ehlo = await client.command("EHLO eleuthia.local", ["250"])
        }

        if (config.user && config.password) {
            await client.command("AUTH LOGIN", ["334"])
            await client.command(Buffer.from(config.user, "utf8").toString("base64"), ["334"])
            await client.command(Buffer.from(config.password, "utf8").toString("base64"), ["235"])
        }

        await client.command(`MAIL FROM:<${config.fromEmail.trim()}>`, ["250"])
        await client.command(`RCPT TO:<${message.to.trim()}>`, ["250", "251"])
        await client.command("DATA", ["354"])
        const mime = buildMimeMessage({
            fromEmail: config.fromEmail,
            fromName: config.fromName,
            to: message.to,
            subject: message.subject,
            text: message.text,
            html: message.html,
        })
        await client.command(`${mime}\r\n.`, ["250"])
        await client.command("QUIT", ["221"]).catch(() => {})
    } finally {
        client.close()
    }
}

export function createSmtpEmailSender(
    smtp: SmtpConfig | undefined,
    logger?: Logger,
    appName = "Eleuthia",
): AuthEmailSender {
    return {
        async sendMfaCode({ to, code, expiresMinutes }) {
            if (!smtp) {
                logger?.info("SMTP not configured; dev MFA code for {to}: {code} (expires in {min}m)", {
                    to,
                    code,
                    min: expiresMinutes,
                })
                return
            }
            await sendSmtpMail(smtp, {
                to,
                subject: `Your ${appName} verification code`,
                text: `Your ${appName} verification code is: ${code}\n\nThis code expires in ${expiresMinutes} minutes.`,
            })
        },
    }
}
