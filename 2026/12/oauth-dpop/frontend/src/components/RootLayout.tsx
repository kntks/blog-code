import { Link, Outlet } from "@tanstack/react-router";
import styles from "./Learning.module.css";

export function RootLayout() {
  return (
    <div className={styles.app}>
      <nav className={styles.nav} aria-label="メインナビゲーション">
        <Link to="/" activeOptions={{ exact: true }} className={styles.navLink}>
          学習ガイド
        </Link>
        <Link to="/public" className={styles.navLink}>
          Public Client
        </Link>
        <Link to="/confidential" className={styles.navLink}>
          Confidential Client
        </Link>
        <Link to="/confidential-par" className={styles.navLink}>
          Confidential Client + PAR
        </Link>
      </nav>
      <Outlet />
    </div>
  );
}
