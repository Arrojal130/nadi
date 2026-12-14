import { type IncomingMessage, request } from "node:http";

/**
 * A one-time owner invite from the Nadi on this machine, so `nadi phone` can hand the phone a link that signs it in.
 * The server takes a plain loopback request as its owner (`fromThisMachine` in server/access/auth.ts), so this gives
 * no one anything a command on this machine could not already do. Undefined when the server will not make one.
 */
export async function ownerInviteCode(port: number): Promise<string | undefined> {
    try {
        // `agent: false` and not `fetch`: a configured proxy must never see or answer this.
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            request(
                `http://127.0.0.1:${port}/api/invite`,
                {
                    method: "POST",
                    agent: false,
                    headers: { "X-Nadi": "1", "content-type": "application/json" },
                    signal: AbortSignal.timeout(5000),
                },
                resolve,
            )
                .once("error", reject)
                .end(JSON.stringify({ role: "owner" }));
        });
        const chunks: Buffer[] = [];
        let bytes = 0;

        for await (const chunk of response as AsyncIterable<Buffer>) {
            bytes += chunk.length;

            // The answer carries a QR drawing, a few kilobytes of it.
            if (bytes > 256 * 1024) {
                return undefined;
            }

            chunks.push(chunk);
        }

        const invite = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            code?: unknown;
            grant?: { role?: unknown };
        };

        // Anything but an owner's invite would sign the phone in as someone else.
        return response.statusCode === 200 &&
            invite.grant?.role === "owner" &&
            typeof invite.code === "string" &&
            /^[a-z0-9]{10}$/.test(invite.code)
            ? invite.code
            : undefined;
    } catch {
        return undefined;
    }
}
