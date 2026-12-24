// TypeScript bindings for emscripten-generated code.  Automatically generated at compile time.
interface WasmModule {
}

type EmbindString = ArrayBuffer|Uint8Array|Uint8ClampedArray|Int8Array|string;
export interface ClassHandle {
  isAliasOf(other: ClassHandle): boolean;
  delete(): void;
  deleteLater(): this;
  isDeleted(): boolean;
  // @ts-ignore - If targeting lower than ESNext, this symbol might not exist.
  [Symbol.dispose](): void;
  clone(): this;
}
export interface Molecule extends ClassHandle {
  sanitize(): string;
  numAtoms(): number;
  numHeavyAtoms(): number;
  fragmentCount(): number;
  conformerCount(): number;
  setAtomMapNum(_0: number, _1: number): void;
  clearAtomMaps(): void;
  toSmiles(_0: boolean, _1: boolean): string;
  atomsJson(): string;
  bondsJson(): string;
  descriptorsJson(): string;
  addHs(): Molecule;
  embed(_0: number): number;
  enforceChirality(): boolean;
  mmffHasAllParams(): boolean;
  mmffMinimize(_0: number, _1: number): string;
  coordinatesJson(_0: number): string;
  addConformer(_0: any): void;
  setProp(_0: EmbindString, _1: EmbindString): void;
  hasProp(_0: EmbindString): boolean;
  getProp(_0: EmbindString): string;
  toSdfV3000(): string;
}

interface EmbindModule {
  rdkitVersion(): string;
  Molecule: {
    fromSmiles(_0: EmbindString, _1: boolean): Molecule;
    fromGraph(_0: any, _1: any): Molecule;
    fromSdf(_0: EmbindString): Molecule;
  };
}

export type MainModule = WasmModule & EmbindModule;
export default function MainModuleFactory (options?: unknown): Promise<MainModule>;
