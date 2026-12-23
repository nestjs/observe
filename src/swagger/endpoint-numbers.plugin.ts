/*
 * The page's part: two Swagger UI plugins.
 *
 * `@nestjs/swagger` writes the functions among its options into the page as
 * text. So each is whole in itself: it may use what a browser has, and
 * nothing of this module, not even a constant above it. The spec runs them
 * alone to hold them to that.
 */

declare const SwaggerUIBundle: { plugins: { DownloadUrl: unknown } };
declare const location: { pathname: string };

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

  const source = `${location.pathname.replace(/\/(index\.html)?$/, "")}/observe-numbers.json`;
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
    const [answer, setAnswer] = React.useState(null);
    React.useEffect(() => {
      let shown = true;
      if (search !== null) {
        void ask(search).then((given) => shown && setAnswer(given));
      }
      return () => {
        shown = false;
      };
    }, [search]);
    return answer;
  };

  /** `/orders/{id}` of the document, among what the router calls it. */
  const find = (all: any, method: string, path: string): any => {
    const shape = path.replace(/\{[^}]*\}/g, "{}");
    // A document may leave out the prefix every route has.
    for (const prefix of ["", all?.prefix ?? ""]) {
      const route = `${prefix}${shape}`.replace(/(.)\/+$/, "$1");
      const key = `${method.toUpperCase()} ${route}`;
      const numbers = all?.endpoints?.[key];
      if (numbers) {
        return { key, ...numbers };
      }
    }
    return null;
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
  const bars = (e: any, series: any[]): unknown => {
    const most = Math.max(1, ...series.map(({ calls }) => calls));
    const thisHour = Math.floor(Date.now() / 3_600_000);
    return e(
      "svg",
      {
        viewBox: `0 0 ${series.length * 4} 48`,
        preserveAspectRatio: "none",
        role: "img",
        "aria-label": "Calls hour by hour",
      },
      series.map(({ calls, failed }, index) => {
        const x = index * 4;
        const height = (calls / most) * 48;
        const red = failed ? Math.max(1.5, (failed / most) * 48) : 0;
        const hour = new Date(
          (thisHour - (series.length - 1 - index)) * 3_600_000,
        );
        return e(
          "g",
          { key: index },
          e(
            "title",
            null,
            `${`${hour.getHours()}`.padStart(2, "0")}:00: ${whole(calls)} calls${
              failed ? `, ${whole(failed)} failed` : ""
            }`,
          ),
          // The whole height answers to the pointer, not the bar alone.
          e("rect", { className: "observe-hour", x, width: 4, height: 48 }),
          e("rect", { x, y: 48 - height, width: 3, height }),
          red > 0 &&
            e("rect", {
              className: "observe-failed",
              x,
              y: 48 - red,
              width: 3,
              height: red,
            }),
        );
      }),
    );
  };

  return {
    wrapComponents: {
      /** The closed row's path. Its summary follows, then the numbers. */
      OperationSummaryPath:
        (Original: any, { React }: any) =>
        (props: any): unknown => {
          const e = React.createElement;
          const all = useAnswer(React, "");
          const { operationProps } = props;
          const it = find(
            all,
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
        (Original: any, { React }: any) =>
        (props: any): unknown => {
          const e = React.createElement;
          const all = useAnswer(React, "");
          const [path, method] = props.pathMethod;
          const it = find(all, method, path);
          const details = useAnswer(
            React,
            it && `?endpoint=${encodeURIComponent(it.key)}`,
          );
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
                  details?.series && bars(e, details.series),
                ),
              ),
            e(Original, props),
          );
        },

      /** The documented answers, and below them the others it gave. */
      responses:
        (Original: any, { React }: any) =>
        (props: any): unknown => {
          const e = React.createElement;
          const it = find(useAnswer(React, ""), props.method, props.path);
          const details = useAnswer(
            React,
            it && `?endpoint=${encodeURIComponent(it.key)}`,
          );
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
