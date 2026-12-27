import { Suspense } from "react"
import type { Metadata } from "next"
import { AppMenu, UserMenu } from "@NamelessLiberty/eleuthia-lib/react"
import { AppSidebar, AppSidebarProvider, LanguageProvider, SidebarInset, ThemeProvider } from "@NamelessLiberty/hephaestus"
import { AppProviders } from "../components/app-providers"
import { publicAppConfig } from "../config/app"
import { sidebarConfig } from "../config/sidebar"
import "./globals.css"

export const metadata: Metadata = {
  metadataBase: new URL(`http://localhost:${publicAppConfig.next.port}`),
  title: {
    default: publicAppConfig.name,
    template: `${publicAppConfig.name} | %s`,
  },
  description: publicAppConfig.description,
  applicationName: publicAppConfig.name,
  icons: {
    icon: "/favicon.ico",
    apple: "/apple-icon.png",
  },
  openGraph: {
    title: publicAppConfig.name,
    description: publicAppConfig.description,
    type: "website",
    images: [{ url: "/logo.png", width: 512, height: 512, alt: publicAppConfig.name }],
  },
  twitter: {
    card: "summary",
    title: publicAppConfig.name,
    description: publicAppConfig.description,
    images: ["/logo.png"],
  },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang={publicAppConfig.ui.defaultLocale}
      data-theme={publicAppConfig.ui.defaultTheme}
      suppressHydrationWarning
      className="h-full font-sans antialiased"
    >
      <body className="flex min-h-full flex-col">
        <ThemeProvider defaultTheme={publicAppConfig.ui.defaultTheme}>
          <LanguageProvider defaultLocale={publicAppConfig.ui.defaultLocale}>
            <AppProviders isDev={Bun.env.BUN_ENV === "development"}>
              <AppSidebarProvider initialConfig={sidebarConfig}>
                <Suspense>
                  <AppSidebar
                    header={<AppMenu currentAppId={publicAppConfig.id} />}
                    footer={<UserMenu />}
                    hiddenRoutes={publicAppConfig.ui.hiddenSidebarRoutes}
                  />
                </Suspense>
                <SidebarInset>{children}</SidebarInset>
              </AppSidebarProvider>
            </AppProviders>
          </LanguageProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
