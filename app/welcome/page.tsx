import StickyHeader from "./StickyHeader";
import MidpointPreview from "./MidpointPreview";
import hero from "./hero.module.css";
import Link from "next/link";
import {
  DoorOpen,
  Link2,
  ArrowRight,
  ArrowUpRight,
  Check,
  CodeXml,
  GitBranch,
  NotebookPen,
  Play,
  SquareTerminal,
  Video,
  Server,
} from "lucide-react";
import Brand from "@/components/Brand";
import ThemeSwitch from "@/components/ThemeSwitch";
import "./landing.css";

const repository = "https://github.com/unemployedgang/minorproject";

const steps = [
  {
    Icon: DoorOpen,
    title: "Create a room",
    detail: "Spin up an isolated session protected by a custom room password.",
  },
  {
    Icon: Link2,
    title: "Share the link",
    detail: "Send your candidate or peer the direct room URL and access key.",
  },
  {
    Icon: CodeXml,
    title: "Interview together",
    detail: "Hop on video, write code simultaneously, and execute in real time.",
  },
];

const tools = [
  {
    Icon: Video,
    title: "Low-latency video call",
    detail: "Talk through trade-offs and system design over a direct WebRTC call.",
  },
  {
    Icon: Play,
    title: "Sandboxed execution",
    detail: "Run code via Judge0 and inspect stdout, exit codes, and runtime together.",
  },
  {
    Icon: NotebookPen,
    title: "Inline interview notes",
    detail: "Drop prompts, edge cases, or evaluation notes directly inside the buffer.",
  },
];

export default function LandingPage() {
  return (
    <div className="site">
      <StickyHeader>
        <div className="nav-pill">
          <Brand />
          <nav aria-label="Main navigation">
            <a href="#workflow">How it works</a>
            <a href="#inside">Inside the room</a>
            <a href="#hosting">Self-hosting</a>
          </nav>
          <div className="nav-actions">
            <ThemeSwitch />
            <Link className="nav-join" href="/?action=join">
              Join room
            </Link>
            <Link className="nav-create" href="/?action=create">
              Create room <ArrowUpRight size={15} />
            </Link>
          </div>
        </div>
      </StickyHeader>

      <main>
        <section className={hero.hero}>
          <div className={hero.copy}>
            <p className={hero.eyebrow}>Self-hosted technical interviews</p>
            <h1>Talk it through.<br /><em>Code it together.</em></h1>
            <p className={hero.intro}>A shared editor, a video call, and a terminal. Open a private room and work through the problem side by side.</p>
            <div className={hero.actions}>
              <Link className="primary-button" href="/?action=create">Create a room <ArrowRight size={16} /></Link>
              <Link className="secondary-button" href="/?action=join">Join with code</Link>
            </div>
          </div>
          <MidpointPreview />
        </section>
        <section id="workflow" className="workflow">
          <div className="site-wrap">
            <div className="section-header">
              <span className="section-tag">Workflow</span>
              <h2>Zero setup for your candidate</h2>
            </div>

            <ol className="steps">
              {steps.map(({ Icon, title, detail }, i) => (
                <li className="step-card" key={title}>
                  <div className="step-top">
                    <span className="step-number">0{i + 1}</span>
                    <div className="step-icon">
                      <Icon size={18} />
                    </div>
                  </div>
                  <h3>{title}</h3>
                  <p>{detail}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="inside" className="site-wrap inside">
          <div className="section-header">
            <span className="section-tag">Workspace</span>
            <h2>Everything inside the room</h2>
            <p>Built for clarity on both sides of the technical screen.</p>
          </div>

          <div className="bento-grid">
            <article className="bento-card bento-featured">
              <div className="bento-icon">
                <CodeXml size={20} />
              </div>
              <div className="bento-content">
                <h3>Multiplayer Monaco editor</h3>
                <p>
                  Follow live cursor selections, syntax highlighting, and synchronized
                  buffer edits without keystroke lag.
                </p>
                <div className="feature-example">
                  <GitBranch size={14} />
                  <code>solution.py</code>
                  <span className="pill-tag">Synced in real time</span>
                </div>
              </div>
            </article>

            {tools.map(({ Icon, title, detail }) => (
              <article className="bento-card" key={title}>
                <div className="bento-icon">
                  <Icon size={20} />
                </div>
                <div className="bento-content">
                  <h3>{title}</h3>
                  <p>{detail}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section id="hosting" className="site-wrap hosting">
          <div className="hosting-card">
            <div className="hosting-copy">
              <div className="hosting-badge">
                <Server size={13} />
                <span>Self-Hosted Architecture</span>
              </div>
              <h2>Own your interview stack.</h2>
              <p>
                Deploy the signaling server, frontend, and Judge0 execution workers on
                your own VPS with a single Docker Compose command.
              </p>
              <ul className="hosting-list">
                {["Your candidate data", "Your TURN & signaling servers", "Your execution sandbox"].map(
                  (item) => (
                    <li key={item}>
                      <span className="check-box">
                        <Check size={13} />
                      </span>
                      {item}
                    </li>
                  )
                )}
              </ul>
            </div>

            <div className="hosting-terminal">
              <div className="terminal-header">
                <span>bash</span>
                <span>docker-compose.yml</span>
              </div>
              <pre>
                <span className="prompt">$</span>
                <code>docker compose up -d --build</code>
              </pre>
              <a
                className="hosting-link"
                href={`${repository}#self-hosted-httpswss--turn-deployment`}
                target="_blank"
                rel="noreferrer"
              >
                Read the deployment guide <ArrowUpRight size={14} />
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="site-wrap site-footer">
        <div className="footer-left">
          <Brand />
          <span className="footer-copy">Built for focused technical interviews.</span>
        </div>
        <nav aria-label="Footer">
          <a href="#workflow">How it works</a>
          <a href="#inside">Features</a>
          <a href={repository} target="_blank" rel="noreferrer">
            GitHub <ArrowUpRight size={13} />
          </a>
        </nav>
      </footer>
    </div>
  );
}