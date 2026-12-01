# @enigmax/lyra

Lyra is an optional enigma agent that makes an app feel instant and easy to use: every screen
appears the moment it is clicked, every destination is found at a glance in a structured nav,
every state says what to do next, and nothing looks like a template. Every finding comes with a
measurement or a screenshot taken in a real browser through the Chrome DevTools MCP server.

This package ships only static assets. It is **not** a runtime dependency of enigma-cli and is
**not** installed by default. enigma-cli fetches it on demand when you enable the agent and
deploys it into an **isolated agent context**, so these skills never load into your normal
coding agent.

```bash
enigma agent install lyra  # fetch the agent
enigma lyra                # launch an agent with only Lyra's skills, commands and browser
```

Inside the session: `/ux` (everything), `/instant` (first load and navigation speed), `/nav`
(sidebar and menu structure), `/polish` (states, dead ends and visual defects).

## License

Apache-2.0. See [LICENSE](./LICENSE).
