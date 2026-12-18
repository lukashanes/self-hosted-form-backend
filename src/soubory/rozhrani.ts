// Operace společné pro přílohy, nouzové kopie a denní značky.
export interface Objekt {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  customMetadata?: Record<string, string>;
}
export interface Zapis {
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType?: string };
}
export interface Vyber {
  prefix?: string; cursor?: string; startAfter?: string; limit?: number; include?: 'customMetadata'[];
}
export interface Soubory {
  head(key: string): Promise<Objekt | null>;
  get(key: string): Promise<(Objekt & { arrayBuffer(): Promise<ArrayBuffer> }) | null>;
  put(key: string, data: string | Uint8Array<ArrayBuffer>, volby?: Zapis): Promise<Objekt | null>;
  delete(key: string | string[]): Promise<void>;
  list(volby: Vyber): Promise<{ objects: Objekt[]; truncated: boolean; cursor?: string }>;
}
