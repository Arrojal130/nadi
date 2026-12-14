import type { FileHandle } from "node:fs/promises";
import { MAX_BYTES, MAX_LINE, type HistoryBudget } from "../bounds.ts";

const CHUNK = 64 * 1024;

export type Line = { text: string; start: number };

/** Cooperative byte/time caps; lookahead bytes count even if the caller stops at the first match. */
export class JsonlStream implements AsyncIterable<Line> {
    readonly #file: FileHandle;
    readonly #budget: HistoryBudget;
    readonly #size: number;
    readonly #buffer = Buffer.alloc(CHUNK);
    #position = 0;
    #available = 0;
    #from = 0;
    #parts: Buffer[] = [];
    #length = 0;
    resumeAt = 0;
    dropping = false;
    omitted = false;

    constructor(file: FileHandle, size: number, budget: HistoryBudget) {
        this.#file = file;
        this.#size = size;
        this.#budget = budget;
    }

    get unfinished() {
        return this.resumeAt < this.#size;
    }

    seek(offset: number, dropping = false) {
        if (offset !== this.#position || dropping !== this.dropping) {
            this.#from = this.#available = this.#length = 0;
            this.#parts = [];
            this.#position = this.resumeAt = offset;
            this.dropping = dropping;
        }
    }

    async #fill() {
        const take = Math.min(CHUNK, MAX_BYTES - this.#budget.bytes, this.#size - this.#position);

        if (take <= 0) {
            return false;
        }

        const { bytesRead } = await this.#file.read(this.#buffer, 0, take, this.#position);

        this.#budget.bytes += bytesRead;
        this.#from = 0;
        this.#available = bytesRead;
        this.omitted ||= bytesRead === 0;

        return bytesRead > 0;
    }

    #consume() {
        const chunk = this.#buffer.subarray(this.#from, this.#available);
        const newline = chunk.indexOf(10);
        const part = newline < 0 ? chunk : chunk.subarray(0, newline);
        const consumed = part.length + Number(newline >= 0);

        this.#length += part.length;
        this.#position += consumed;
        this.#from += consumed;

        if (this.#length > MAX_LINE) {
            this.dropping = this.omitted = true;
            this.#parts.length = 0;
        }

        if (!this.dropping) {
            this.#parts.push(Buffer.from(part));
        }

        if (newline >= 0 || this.#position === this.#size) {
            return this.#finish();
        }

        if (this.dropping) {
            this.resumeAt = this.#position;
        }

        return undefined;
    }

    #finish(): Line | undefined {
        const start = this.resumeAt;
        const text = this.dropping
            ? undefined
            : Buffer.concat(this.#parts, this.#length).toString("utf8");

        this.resumeAt = this.#position;
        this.dropping = false;
        this.#parts.length = this.#length = 0;

        return text === undefined ? undefined : { text, start };
    }

    async readLine(): Promise<Line | undefined> {
        while (this.#budget.remainingMs > 0) {
            if (this.#from === this.#available && !(await this.#fill())) {
                break;
            }

            if (this.#budget.remainingMs === 0) {
                break;
            }

            const line = this.#consume();

            if (line) {
                return line;
            }
        }

        return undefined;
    }

    [Symbol.asyncIterator]() {
        return {
            next: async (): Promise<IteratorResult<Line>> => {
                const line = await this.readLine();

                return line ? { value: line, done: false } : { value: undefined, done: true };
            },
        };
    }
}
