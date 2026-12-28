import { loadAsResolvedBy, loadOptionalPeer } from "./optional-peer.util.js";

type RecordListener = (record: string) => void;

/** What a pino logger writes to: a file, or any stream. */
interface Destination {
  fd?: unknown;
  /** Of `pino.multistream()`: what it writes each record to. */
  streams?: Array<{ stream: Destination }>;
  write: (record: unknown, ...rest: unknown[]) => unknown;
}

type PinoLogger = Record<symbol, any>;

interface Pino {
  (options: object, destination: Destination): PinoLogger;
  symbols: { writeSym: symbol; streamSym: symbol };
}

/** Packages that may run on a copy of pino other than the application's. */
const PINO_DEPENDENTS = ["nestjs-pino", "pino-http", "fastify"];

const STANDARD_OUTPUTS = new Set<unknown>([1, 2]);

const listeners = new Set<RecordListener>();
const watched = new WeakSet<object>();

/**
 * Tells `listener` of each record pino's loggers write to stdout or stderr,
 * and returns how to stop. pino writes to the file descriptor, past
 * `process.stdout`.
 */
export function onPinoOutput(listener: RecordListener): () => void {
  for (const pino of loadPinoCopies()) {
    ignoringFailure(() => watchLoggers(pino));
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function loadPinoCopies(): Set<Pino> {
  const own = loadOptionalPeer<Pino>("pino");
  const copies = [
    own.installed ? own.module : undefined,
    ...PINO_DEPENDENTS.map((name) => loadAsResolvedBy<Pino>(name, "pino")),
  ];
  return new Set(copies.filter((copy) => copy !== undefined));
}

/** On the prototype every logger shares, so earlier loggers count too. */
function watchLoggers(pino: Pino) {
  const { writeSym, streamSym } = pino.symbols;
  const prototype = findOwner(
    pino({ level: "silent" }, { write() {} }),
    writeSym,
  );
  if (!prototype || watched.has(prototype)) {
    return;
  }
  watched.add(prototype);
  const write = prototype[writeSym];
  prototype[writeSym] = function (this: PinoLogger, ...args: unknown[]) {
    ignoringFailure(() => watchDestination(this[streamSym]));
    return write.apply(this, args);
  };
}

function findOwner(object: PinoLogger, key: symbol): PinoLogger | undefined {
  let owner: PinoLogger | null = object;
  while (owner && !Object.hasOwn(owner, key)) {
    owner = Object.getPrototypeOf(owner);
  }
  return owner ?? undefined;
}

function watchDestination(destination: Destination) {
  if (watched.has(destination)) {
    return;
  }
  watched.add(destination);
  if (Array.isArray(destination.streams)) {
    destination.streams.forEach(({ stream }) => watchDestination(stream));
  }
  if (!writesPastProcessOutput(destination)) {
    return;
  }
  const write = destination.write;
  destination.write = function (this: Destination, ...args) {
    const [record] = args;
    if (typeof record === "string") {
      listeners.forEach((listener) => listener(record));
    }
    return write.apply(this, args);
  };
}

/** `process.stdout` and `process.stderr` are watched on their own. */
function writesPastProcessOutput(destination: Destination): boolean {
  return (
    STANDARD_OUTPUTS.has(destination.fd) &&
    destination !== process.stdout &&
    destination !== process.stderr
  );
}

/** Logging has to keep working when a pino built otherwise cannot be watched. */
function ignoringFailure(watch: () => void) {
  try {
    watch();
  } catch {
    // Its lines are not forwarded, no more.
  }
}
