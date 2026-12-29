import { startLink } from "./lib/link.mjs";
import { startPageService } from "./lib/page-service.mjs";

export function startApp(options = {}, env = process.env) {
  const link = startLink(options, env);
  try {
    const page = startPageService({ link, port: options.pagePort });
    return {
      page,
      link,
      stop() {
        page.stop();
        link.stop();
      },
    };
  } catch (error) {
    link.stop();
    throw error;
  }
}

let app;
export default {
  id: "oerroot-magpie-link",
  server: async (_, options) => {
    app ??= startApp(options ?? {});
    return {};
  },
};
