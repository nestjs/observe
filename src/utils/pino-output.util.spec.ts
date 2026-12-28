import { multistream, pino } from "pino";
import { onPinoOutput } from "./pino-output.util.js";

/** A logger that writes to `fd`, with `write` standing in for the file. */
const loggerTo = (fd: number, write = vi.fn()) =>
  pino({}, { fd, write } as never);

describe("onPinoOutput", () => {
  let stop: () => void;
  let received: unknown[];

  const listen = () => {
    received = [];
    stop = onPinoOutput((record) => {
      received.push(JSON.parse(record).msg);
    });
  };

  afterEach(() => stop());

  it("passes on what loggers write to stdout and stderr", () => {
    const early = loggerTo(1);
    listen();

    early.info("made before");
    loggerTo(2).child({ context: "Orders" }).error("made after");

    expect(received).toEqual(["made before", "made after"]);
  });

  it("passes on what a multistream writes to stdout", () => {
    listen();
    const file = { fd: 12, write: vi.fn() };
    const stdout = { fd: 1, write: () => {} };
    const streams = [{ stream: stdout }, { stream: file }];

    pino({}, multistream(streams as never)).info("to both");

    expect(received).toEqual(["to both"]);
    expect(file.write).toHaveBeenCalledTimes(1);
  });

  it("still writes each line once, whoever listens", () => {
    const write = vi.fn();
    listen();
    const stopOther = onPinoOutput(() => {});
    const logger = loggerTo(1, write);

    logger.info("first");
    logger.info("second");
    stopOther();

    expect(received).toEqual(["first", "second"]);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("leaves out a file, and process.stdout, which is patched itself", () => {
    listen();
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    loggerTo(12).info("to a file");
    pino({}, process.stdout).info("through the stream");
    write.mockRestore();

    expect(received).toEqual([]);
  });

  it("keeps logging to a destination it cannot watch", () => {
    listen();
    const write = vi.fn();
    const logger = pino({}, Object.freeze({ fd: 1, write }) as never);

    logger.info("still written");

    expect(write).toHaveBeenCalledTimes(1);
  });

  it("passes nothing on once stopped", () => {
    listen();
    const write = vi.fn();
    const logger = loggerTo(1, write);
    logger.info("before");
    stop();

    logger.info("after");

    expect(received).toEqual(["before"]);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
