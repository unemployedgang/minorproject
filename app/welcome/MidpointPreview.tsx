"use client";

import { useState } from "react";
import { Braces, Terminal } from "lucide-react";
import styles from "./hero.module.css";

const fixedPoint = 4;

export default function MidpointPreview() {
  const [point, setPoint] = useState(12);
  const midpoint = (fixedPoint + point) / 2;
  return (
    <div className={styles.board}>
      <div className={styles.paper}>
        <div className={styles.sheetTitle}><Braces size={18} /> Midpoint exercise</div>
        <div className={styles.plot} aria-hidden="true">
          <div className={styles.axis} />
          <span className={styles.anchor} style={{ left: "20%" }}>a</span>
          <span className={styles.center} style={{ left: midpoint * 5 + "%" }}>{midpoint}</span>
          <span className={styles.endpoint} style={{ left: point * 5 + "%" }}>b</span>
        </div>
        <div className={styles.adjust}>
          <label htmlFor="example-bound">Move point b</label>
          <input id="example-bound" type="range" min="6" max="20" value={point} onChange={e => setPoint(Number(e.target.value))} />
          <output htmlFor="example-bound">{point}</output>
        </div>
        <div className={styles.terminal}>
          <span><Terminal size={15} /> Python</span>
          <code>midpoint(4, {point}) <strong>→ {midpoint}</strong></code>
        </div>
      </div>
    </div>
  );
}
