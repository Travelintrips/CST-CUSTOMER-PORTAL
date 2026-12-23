import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: false,
    include: ["src/**/*.test.{ts,tsx}"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@shared/api-client-react": path.resolve(__dirname, "./src/shared/api-client-react/index.ts"),
      "@shared/product-templates": path.resolve(__dirname, "./src/shared/product-templates/index.ts"),
      "@shared/service-templates": path.resolve(__dirname, "./src/shared/service-templates/index.ts"),
      "@shared/logistics-constants": path.resolve(__dirname, "./src/shared/logistics-constants/index.ts"),
    },
  },
});
