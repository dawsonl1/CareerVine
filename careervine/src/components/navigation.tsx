/**
 * Navigation component — M3 top app bar + navigation tabs
 *
 * Follows Material Design 3 conventions:
 *   - Surface background for the app bar
 *   - M3 navigation tabs with active indicator pill
 *   - On-surface / on-surface-variant text colours
 */

"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { trackPathForBackNav } from "@/lib/nav-history";
import { useAuth } from "@/components/auth-provider";
import { useCompose } from "@/components/compose-email-context";
import SignOutButton from "@/components/sign-out-button";
import { Users, Calendar, CheckSquare, LayoutDashboard, Sprout, Inbox, MessageSquare, Building2, ShieldCheck } from "lucide-react";
import SetupBanner from "@/components/setup-banner";
import { Tooltip } from "@/components/ui/tooltip";

export default function Navigation() {
  const { user } = useAuth();
  const pathname = usePathname();
  const { gmailConnected, unreadCount, isFreeOutreach } = useCompose();

  // Record the pathname trail so detail-page Back buttons can tell
  // in-app arrivals (router.back) from direct loads (default route).
  useEffect(() => {
    trackPathForBackNav(pathname);
  }, [pathname]);

  if (!user) return null;

  const showAdmin = user.app_metadata?.role === "admin";

  const navItems = [
    { href: "/", label: "Home", icon: LayoutDashboard },
    { href: "/meetings", label: "Activity", icon: MessageSquare },
    { href: "/contacts", label: "Contacts", icon: Users },
    { href: "/companies", label: "Companies", icon: Building2 },
    { href: "/action-items", label: "Actions", icon: CheckSquare },
  ];

  return (
    <nav className="bg-background sticky top-0 z-50 border-b border-outline-variant">
      <div className="px-4 sm:px-6 lg:px-8">
        {/* Top bar */}
        <div className="flex items-center h-[72px]">
          {/* Brand */}
          <Link href="/" className="flex shrink-0 items-center gap-2.5 group">
            <Sprout className="h-8 w-8 text-primary" />
            <span className="text-[26px] font-medium tracking-tight text-foreground">
              CareerVine
            </span>
          </Link>

          {/* Desktop nav tabs — single-row layout only when the full labeled pills fit */}
          <div className="hidden min-[1200px]:flex items-center gap-1 2xl:gap-1.5 shrink-0 ml-10">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`state-layer flex items-center gap-2.5 px-4 2xl:px-5 h-11 rounded-full text-base font-medium transition-colors ${
                    active
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-muted-foreground hover:text-foreground hover:bg-surface-container-high"
                  }`}
                >
                  <Icon className="h-5 w-5" />
                  {item.label}
                </Link>
              );
            })}
          </div>

          {/* User area */}
          <div className="flex flex-1 items-center justify-end gap-2.5">
            {/* Inbox / Outreach icon — always visible, shows indicator when not connected */}
            <Tooltip label={gmailConnected ? (isFreeOutreach ? "Outreach" : "Inbox") : "Connect Gmail to use Inbox"}>
              <Link
                href={gmailConnected ? "/inbox" : "/settings?tab=integrations"}
                className={`state-layer relative w-11 h-11 rounded-[10px] flex items-center justify-center transition-colors ${
                  pathname.startsWith("/inbox")
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-muted-foreground hover:text-foreground hover:bg-surface-container-high"
                }`}
              >
                <Inbox className="h-5 w-5" />
                {gmailConnected && unreadCount > 0 && (
                  <span className="absolute top-1 right-1 min-w-[16px] h-4 px-1 flex items-center justify-center rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold leading-none">
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                )}
                {!gmailConnected && (
                  <span className="absolute top-1 right-1 w-2.5 h-2.5 rounded-full bg-tertiary border-2 border-background" />
                )}
              </Link>
            </Tooltip>
            {/* Calendar icon */}
            <Tooltip label="Calendar">
              <Link
                href="/calendar"
                className={`state-layer w-11 h-11 rounded-[10px] flex items-center justify-center transition-colors ${
                  pathname.startsWith("/calendar")
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-muted-foreground hover:text-foreground hover:bg-surface-container-high"
                }`}
              >
                <Calendar className="h-5 w-5" />
              </Link>
            </Tooltip>
            {showAdmin && (
              <Tooltip label="Admin">
                <Link
                  href="/admin"
                  className={`state-layer w-11 h-11 rounded-[10px] flex items-center justify-center transition-colors ${
                    pathname.startsWith("/admin")
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-muted-foreground hover:text-foreground hover:bg-surface-container-high"
                  }`}
                >
                  <ShieldCheck className="h-5 w-5" />
                </Link>
              </Tooltip>
            )}
            <div className="hidden 2xl:flex flex-col items-end ml-1">
              <span className="text-base font-medium text-foreground leading-tight">
                {user.user_metadata?.first_name || "User"}
              </span>
              <span className="text-sm text-muted-foreground leading-tight">
                {user.email}
              </span>
            </div>
            <Link href="/settings" className="w-11 h-11 rounded-full bg-primary-container flex items-center justify-center text-on-primary-container text-base font-medium hover:ring-2 hover:ring-primary/30 transition-all" title="Settings">
              {(user.user_metadata?.first_name?.[0] || user.email?.[0] || "U").toUpperCase()}
            </Link>
            <SignOutButton />
          </div>
        </div>

        {/* Second-tier tab row — shown whenever the single-row layout would overflow */}
        <div className="flex min-[1200px]:hidden -mx-4 border-t border-outline-variant">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`group flex-1 flex flex-col items-center gap-0.5 py-3 text-xs font-medium transition-colors ${
                  active
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <div className={`px-5 py-1 rounded-full transition-colors ${active ? "bg-secondary-container" : "group-hover:bg-surface-container-high"}`}>
                  <Icon className="h-5 w-5" />
                </div>
                {item.label}
              </Link>
            );
          })}
        </div>
      </div>
      <SetupBanner />
    </nav>
  );
}
