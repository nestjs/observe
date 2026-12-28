import type { INestApplication } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import type { ObserveOptions } from "../interfaces/observe-options.interface.js";

/** What each application's ObserveModule was set up with. */
const optionsByHost = new WeakMap<HttpAdapterHost, ObserveOptions>();

/**
 * Notes what an application's ObserveModule resolved its options to, for what
 * runs outside of its providers - see `optionsOfApplication`.
 */
export function recordOptionsOfApplication(
  httpAdapterHost: HttpAdapterHost,
  options: ObserveOptions,
): void {
  optionsByHost.set(httpAdapterHost, options);
}

/**
 * The options of an application's ObserveModule, if it has one.
 *
 * Asked by the adapter host, which every application has. `app.get` of a
 * provider that is not there cannot be caught: on an application from
 * `NestFactory` it logs the error and ends the process.
 */
export function optionsOfApplication(
  app: INestApplication,
): ObserveOptions | undefined {
  return optionsByHost.get(app.get(HttpAdapterHost));
}
