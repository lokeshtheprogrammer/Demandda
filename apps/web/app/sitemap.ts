import type { MetadataRoute } from "next";

export default function sitemap(): MetadataRoute.Sitemap {
  return ["", "/how-it-works", "/pricing", "/security", "/contact"].map(
    (path) => ({
      url: `http://localhost:3000${path}`,
      lastModified: new Date(),
    }),
  );
}
