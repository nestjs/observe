/*
 * The page's part: two Swagger UI plugins.
 *
 * `@nestjs/swagger` writes the functions among its options into the page as
 * text. So each is whole in itself: it may use what a browser has, and
 * nothing of this module, not even a constant above it. The spec runs them
 * alone to hold them to that.
 */

declare const SwaggerUIBundle: { plugins: { DownloadUrl: unknown } };
declare const location: { pathname: string; href: string };

/**
 * Not for the page. What a build tool puts around the functions that have a
 * name in the plugins below, it puts around this one too, and `forPage` reads
 * here what that is called.
 */
export function namedFunction(): unknown {
  const named = (): number => 0;
  return named;
}

/** What the page has without plugins of its own: naming any replaces it. */
export function DownloadUrl(): unknown {
  return SwaggerUIBundle.plugins.DownloadUrl;
}

/**
 * What each endpoint did: on its closed row, and when it is open as a panel
 * above its parameters, with the answers nobody documented below its
 * responses.
 *
 * An endpoint without numbers is left as it is. The page cannot know whether
 * nobody called it or its route is called something else than in the document.
 */
export function EndpointNumbersPlugin(): unknown {
  const SLOW_MS = 1000;
  const FAILING = 0.05;
  /**
   * Answers no document has: "not modified", which the framework gives by
   * itself, and the one the agent reports for a caller that hung up.
   */
  const NOT_AN_ANSWER = new Set(["304", "499"]);

  const page = location.pathname.replace(/\/(index\.html)?$/, "");
  const source = `${page}/observe-numbers.json`;
  const asked = new Map<string, Promise<any>>();

  const ask = (search: string): Promise<any> => {
    let answer = asked.get(search);
    if (!answer) {
      answer = fetch(source + search)
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null);
      asked.set(search, answer);
    }
    return answer;
  };

  /** What was asked for, once it is there; nothing for `null`. */
  const useAnswer = (React: any, search: string | null): any => {
    const [given, setGiven] = React.useState({});
    React.useEffect(() => {
      let shown = true;
      if (search !== null) {
        void ask(search).then(
          (answer) => shown && setGiven({ search, answer }),
        );
      }
      return () => {
        shown = false;
      };
    }, [search]);
    return given.search === search ? given.answer : null;
  };

  /**
   * Whether the document on the page is the application's own: it can offer
   * other services' too. The one that is written into the page has no address.
   */
  const isOwn = (address: string, documents: string[]): boolean => {
    const at = (url: string): string => {
      const { origin, pathname } = new URL(url, location.href);
      return origin + pathname;
    };
    try {
      return (
        !address || documents.some((each) => at(page + each) === at(address))
      );
    } catch {
      // Whatever a reader typed into the page's field for one.
      return false;
    }
  };

  /** What is known of an endpoint, and what to ask for the rest of it. */
  const useEndpoint = (
    { React, specSelectors }: any,
    method: string,
    path: string,
  ): any => {
    const all = useAnswer(React, "");
    const key = `${method.toUpperCase()} ${path}`;
    const it =
      all?.endpoints?.[key] && isOwn(specSelectors.url(), all.documents)
        ? all.endpoints[key]
        : null;
    return { all, it, search: it && `?endpoint=${encodeURIComponent(key)}` };
  };

  const time = (ms: number): string =>
    ms >= 1000
      ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
      : `${ms > 0 && ms < 1 ? "<1" : Math.round(ms)} ms`;
  const share = (part: number): string =>
    part === 0 ? "0%" : part < 0.001 ? "<0.1%" : `${(part * 100).toFixed(1)}%`;
  const whole = (count: number): string => count.toLocaleString("en-US");
  const short = (count: number): string =>
    count >= 10_000
      ? `${Math.round(count / 1000)}k`
      : count >= 1000
        ? `${(count / 1000).toFixed(1)}k`
        : `${Math.round(count)}`;
  const often = (calls: number, hours: number): string => {
    const perHour = calls / hours;
    return perHour >= 60
      ? `${short(perHour / 60)}/min`
      : `${perHour >= 1 ? short(perHour) : "<1"}/h`;
  };
  const redIf = (bad: boolean): string => (bad ? "observe-bad" : "");

  /** Calls hour by hour, and what failed of them at the foot of each bar. */
  const bars = (e: any, series: any[], from: string): unknown => {
    const most = Math.max(1, ...series.map(({ calls }) => calls));
    const began = Date.parse(from);
    return e(
      "svg",
      {
        viewBox: `0 0 ${series.length * 4} 48`,
        preserveAspectRatio: "none",
        // As attributes too, and so are the colours: a page's security policy
        // can keep the styles out.
        width: "100%",
        height: 48,
        role: "img",
        "aria-label": "Calls hour by hour",
      },
      series.map(({ calls, failed }, index) => {
        const x = index * 4;
        const height = (calls / most) * 48;
        const red = failed ? Math.max(1.5, (failed / most) * 48) : 0;
        const hour = new Date(began + index * 3_600_000);
        // Not every time zone is whole hours away.
        const clock = [hour.getHours(), hour.getMinutes()]
          .map((part) => `${part}`.padStart(2, "0"))
          .join(":");
        return e(
          "g",
          { key: index },
          !Number.isNaN(began) &&
            e(
              "title",
              null,
              `${clock}: ${whole(calls)} calls${
                failed ? `, ${whole(failed)} failed` : ""
              }`,
            ),
          // The whole height answers to the pointer, not the bar alone.
          e("rect", {
            className: "observe-hour",
            x,
            width: 4,
            height: 48,
            fill: "currentColor",
            fillOpacity: 0,
          }),
          e("rect", {
            x,
            y: 48 - height,
            width: 3,
            height,
            fill: "currentColor",
            fillOpacity: 0.4,
          }),
          red > 0 &&
            e("rect", {
              className: "observe-failed",
              x,
              y: 48 - red,
              width: 3,
              height: red,
              fill: "#c4243d",
              fillOpacity: 1,
            }),
        );
      }),
    );
  };

  return {
    wrapComponents: {
      /** The closed row's path. Its summary follows, then the numbers. */
      OperationSummaryPath:
        (Original: any, system: any) =>
        (props: any): unknown => {
          const { React } = system;
          const e = React.createElement;
          const { operationProps } = props;
          const { all, it } = useEndpoint(
            system,
            operationProps.get("method"),
            operationProps.get("path"),
          );
          const failing = it && it.failed / it.calls;
          return e(
            React.Fragment,
            null,
            e(Original, props),
            it &&
              e(
                "span",
                { className: "observe-numbers" },
                e(
                  "span",
                  { className: redIf(it.p95 >= SLOW_MS) },
                  e("i", null, "P95 "),
                  time(it.p95),
                ),
                e(
                  "span",
                  { className: redIf(failing >= FAILING) },
                  share(failing),
                  e("i", null, " failing"),
                ),
                e("span", null, often(it.calls, all.hours)),
              ),
          );
        },

      /** The first thing in an open one. */
      parameters:
        (Original: any, system: any) =>
        (props: any): unknown => {
          const { React } = system;
          const e = React.createElement;
          const [path, method] = props.pathMethod;
          const { all, it, search } = useEndpoint(system, method, path);
          const details = useAnswer(React, search);
          const failing = it && it.failed / it.calls;
          const fact = (name: string, value: string, bad = false): unknown =>
            e(
              "div",
              { key: name },
              e("dt", null, name),
              e("dd", { className: redIf(bad) }, value),
            );
          return e(
            React.Fragment,
            null,
            it &&
              e(
                "div",
                { className: "opblock-section observe-panel" },
                e(
                  "div",
                  { className: "opblock-section-header" },
                  e(
                    "h4",
                    { className: "opblock-title" },
                    `${all.name ? `${all.name}, last` : "Last"} ${all.hours} hours`,
                  ),
                  details?.url &&
                    e(
                      "a",
                      {
                        href: details.url,
                        target: "_blank",
                        rel: "noreferrer",
                      },
                      "Open in NestJS Observe",
                    ),
                ),
                e(
                  "div",
                  { className: "observe-body" },
                  e(
                    "dl",
                    null,
                    fact("P95", time(it.p95), it.p95 >= SLOW_MS),
                    fact("Average", time(it.average)),
                    fact("Failing", share(failing), failing >= FAILING),
                    fact("Calls", whole(it.calls)),
                  ),
                  details?.series && bars(e, details.series, details.from),
                ),
              ),
            e(Original, props),
          );
        },

      /** The documented answers, and below them the others it gave. */
      responses:
        (Original: any, system: any) =>
        (props: any): unknown => {
          const { React } = system;
          const e = React.createElement;
          const { search } = useEndpoint(system, props.method, props.path);
          const details = useAnswer(React, search);
          const documented = new Set<string>(
            (props.responses?.keySeq().toJS() ?? []).map((code: unknown) =>
              String(code).toUpperCase(),
            ),
          );
          // A failure is no answer to document, and is counted as failing.
          const others = Object.entries<number>(details?.statuses ?? {}).filter(
            ([code]) =>
              Number(code) < 500 &&
              !NOT_AN_ANSWER.has(code) &&
              ![code, `${code[0]}XX`, "DEFAULT"].some((known) =>
                documented.has(known),
              ),
          );
          return e(
            React.Fragment,
            null,
            e(Original, props),
            others.length > 0 &&
              e(
                "div",
                { className: "observe-others" },
                e("h5", null, "Also answered, but not documented"),
                others.map(([code, calls]) =>
                  e(
                    "p",
                    { key: code },
                    e("b", null, code),
                    `${whole(calls)} of the last ${whole(details.counted)} calls`,
                  ),
                ),
              ),
          );
        },
    },
  };
}
