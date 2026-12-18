import { crc32 } from "node:zlib";

/** One message of the AWS event stream encoding, as Bedrock streams it. */
export function eventStreamMessage(eventType: string, payload: object): Buffer {
  const header = (name: string, value: string) => {
    const nameBytes = Buffer.from(name);
    const valueBytes = Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(valueBytes.byteLength);
    // Type 7: a string.
    return Buffer.concat([
      Buffer.from([nameBytes.byteLength]),
      nameBytes,
      Buffer.from([7]),
      length,
      valueBytes,
    ]);
  };
  const headers = Buffer.concat([
    header(":event-type", eventType),
    header(":content-type", "application/json"),
    header(":message-type", "event"),
  ]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(16 + headers.byteLength + body.byteLength, 0);
  prelude.writeUInt32BE(headers.byteLength, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const message = Buffer.concat([prelude, preludeCrc, headers, body]);
  const messageCrc = Buffer.alloc(4);
  messageCrc.writeUInt32BE(crc32(message));
  return Buffer.concat([message, messageCrc]);
}
