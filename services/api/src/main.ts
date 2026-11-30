import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { corsOrigin, corsStartupNotice } from "./cors";

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.setGlobalPrefix("api/v1");
  // Report photos come as a raw JPEG (not JSON): read here, checked and cleaned in reports/report-photos.ts.
  app.useBodyParser("raw", { type: "image/jpeg", limit: "3mb" });
  // Same rule as Socket.IO (src/cors.ts): CORS_ORIGIN, plus the phone on the Wi-Fi in development.
  app.enableCors({ origin: corsOrigin(), credentials: true });
  const notice = corsStartupNotice();
  if (notice) console.warn(notice);
  await app.listen(Number(process.env.PORT ?? 4000), "0.0.0.0");
}

bootstrap();
