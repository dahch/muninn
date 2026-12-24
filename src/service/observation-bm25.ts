import type Database from "better-sqlite3";

interface InstanceRow {
  doc: number;
  col: string;
  offset: number;
  term: string;
}

export const OBSERVATION_BM25_B = 0.25;
export const OBSERVATION_BM25_K1 = 2.0;

export class ObservationBm25Scorer {
  private readonly db: Database.Database;
  private readonly b: number;
  private readonly k1: number;
  private readonly tokDel: Database.Statement;
  private readonly tokIns: Database.Statement;
  private readonly tokSel: Database.Statement;
  private readonly tokCache = new Map<string, string[]>();
  private readonly postings = new Map<string, Map<number, number>>();
  private readonly docLengths = new Map<number, number>();
  private readonly terms: string[] = [];
  private readonly nRows: number;
  private readonly avgdl: number;
  private instances: Map<number, InstanceRow[]> | null = null;

  constructor(
    db: Database.Database,
    b: number = OBSERVATION_BM25_B,
    k1: number = OBSERVATION_BM25_K1
  ) {
    this.db = db;
    this.b = b;
    this.k1 = k1;
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.__obs_inst USING fts5vocab(main, observations_fts, 'instance')"
    );
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.__tok USING fts5(x, tokenize='porter unicode61 remove_diacritics 2')"
    );
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.__tok_v USING fts5vocab(temp, __tok, 'instance')"
    );
    this.tokDel = db.prepare("DELETE FROM temp.__tok");
    this.tokIns = db.prepare("INSERT INTO temp.__tok(x) VALUES (?)");
    this.tokSel = db.prepare("SELECT term FROM temp.__tok_v ORDER BY offset");
    this.nRows = (
      db.prepare("SELECT count(*) c FROM observations_fts").get() as { c: number }
    ).c;
    const rows = db
      .prepare(
        "SELECT doc, term, count(*) cnt FROM temp.__obs_inst GROUP BY doc, term"
      )
      .all() as Array<{ doc: number; term: string; cnt: number }>;
    let total = 0;
    for (const row of rows) {
      let map = this.postings.get(row.term);
      if (!map) {
        map = new Map();
        this.postings.set(row.term, map);
        this.terms.push(row.term);
      }
      map.set(row.doc, row.cnt);
      this.docLengths.set(
        row.doc,
        (this.docLengths.get(row.doc) ?? 0) + row.cnt
      );
      total += row.cnt;
    }
    this.avgdl = this.nRows > 0 ? total / this.nRows : 0;
  }

  private tokenize(text: string): string[] {
    const cached = this.tokCache.get(text);
    if (cached) return cached;
    this.tokDel.run();
    this.tokIns.run(text);
    const tokens = (this.tokSel.all() as Array<{ term: string }>).map(
      (row) => row.term
    );
    this.tokCache.set(text, tokens);
    return tokens;
  }

  private parsePhrases(query: string): Array<{ text: string; prefix: boolean }> {
    const phrases: Array<{ text: string; prefix: boolean }> = [];
    const re = /"([^"]+)"(\*)?/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(query)) !== null) {
      phrases.push({ text: match[1]!, prefix: match[2] !== undefined });
    }
    return phrases;
  }

  private loadInstances(): Map<number, InstanceRow[]> {
    if (this.instances) return this.instances;
    const rows = this.db
      .prepare(
        "SELECT doc, col, offset, term FROM temp.__obs_inst ORDER BY doc, col, offset"
      )
      .all() as InstanceRow[];
    const byDoc = new Map<number, InstanceRow[]>();
    for (const row of rows) {
      let list = byDoc.get(row.doc);
      if (!list) {
        list = [];
        byDoc.set(row.doc, list);
      }
      list.push(row);
    }
    this.instances = byDoc;
    return byDoc;
  }

  private phraseDocFreqs(phrase: {
    text: string;
    prefix: boolean;
  }): Map<number, number> {
    const tokens = this.tokenize(phrase.text);
    if (tokens.length === 0) return new Map();
    if (tokens.length === 1) {
      const token = tokens[0]!;
      const out = new Map<number, number>();
      if (phrase.prefix) {
        for (const term of this.terms) {
          if (!term.startsWith(token)) continue;
          for (const [doc, cnt] of this.postings.get(term) ?? []) {
            out.set(doc, (out.get(doc) ?? 0) + cnt);
          }
        }
      } else {
        for (const [doc, cnt] of this.postings.get(token) ?? []) {
          out.set(doc, cnt);
        }
      }
      return out;
    }
    const byDoc = this.loadInstances();
    const out = new Map<number, number>();
    const matchesToken = (term: string, tokenIndex: number): boolean => {
      const expected = tokens[tokenIndex]!;
      return tokenIndex === tokens.length - 1 && phrase.prefix
        ? term.startsWith(expected)
        : term === expected;
    };
    for (const [doc, insts] of byDoc) {
      const byCol = new Map<string, InstanceRow[]>();
      for (const inst of insts) {
        let list = byCol.get(inst.col);
        if (!list) {
          list = [];
          byCol.set(inst.col, list);
        }
        list.push(inst);
      }
      let count = 0;
      for (const list of byCol.values()) {
        list.sort((a, b) => a.offset - b.offset);
        for (let index = 0; index < list.length; index += 1) {
          if (!matchesToken(list[index]!.term, 0)) continue;
          let ok = true;
          for (let next = 1; next < tokens.length; next += 1) {
            const inst = list[index + next];
            if (
              !inst ||
              inst.offset !== list[index]!.offset + next ||
              !matchesToken(inst.term, next)
            ) {
              ok = false;
              break;
            }
          }
          if (ok) count += 1;
        }
      }
      if (count > 0) out.set(doc, count);
    }
    return out;
  }

  scoreQuery(query: string): (doc: number) => number {
    const phrases = this.parsePhrases(query).map((phrase) => {
      const freqs = this.phraseDocFreqs(phrase);
      const nHit = freqs.size;
      let idf = Math.log((this.nRows - nHit + 0.5) / (nHit + 0.5));
      if (idf <= 0) idf = 1e-6;
      return { freqs, idf };
    });
    const k1 = this.k1;
    const b = this.b;
    const avgdl = this.avgdl;
    return (doc: number): number => {
      let score = 0;
      const length = this.docLengths.get(doc) ?? 0;
      for (const phrase of phrases) {
        const freq = phrase.freqs.get(doc) ?? 0;
        if (freq <= 0) continue;
        score +=
          phrase.idf *
          ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * length) / avgdl)));
      }
      return -score;
    };
  }
}
