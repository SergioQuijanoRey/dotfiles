-- Zellij-style modal keybindings for Rex.
-- Rex defaults stay untouched. Rex rule: newest binding wins and the config
-- file outranks client defaults, so no rex.unbind is needed. We replace
-- ctrl+p (pane.go_to) and ctrl+g (client.favorite.goto) on purpose (see TODO.md).

-- Modes. Exclusive so unbound keys are swallowed mid-mode (zellij behaviour)
-- instead of triggering Rex shortcuts. "copy" is avoided: Rex has its own.
local mode_key = {
	pane = "ctrl+p",
	tab = "ctrl+t",
	resize = "ctrl+q",
	move = "ctrl+h",
	session = "ctrl+o",
	scroll = "ctrl+s",
	locked = "ctrl+g",
}
local mode_names = { "pane", "tab", "resize", "move", "scroll", "session", "tmux", "locked" }
for _, name in ipairs(mode_names) do
	rex.mode(name, { exclusive = true })
end

-- Jump from mode A straight to mode B. Without the exit_all first, modes would
-- stack and Esc would land in the previous mode instead of normal.
rex.action({
	name = "mode_switch",
	title = "Switch Mode",
	args = { name = "string" },
	run = function(ctx, args)
		rex.client.queue("client.mode.exit_all")
		rex.client.queue("client.mode.enter", { name = args.name })
	end,
})

-- Run a client action then return to normal, like zellij's `X; SwitchToMode "normal"`.
rex.action({
	name = "mode_exit_after",
	title = "Run Then Exit Mode",
	args = { action = "string", args = "object?" },
	run = function(ctx, args)
		rex.client.queue(args.action, args.args)
		rex.client.queue("client.mode.exit_all")
	end,
})

-- The key keeps you in the mode (repeatable actions: focus, resize, scroll).
local function bind_stay(mode, key, action, args)
	rex.bind(mode .. "/" .. key, action, args)
end

-- The key runs the action and returns to normal (one-shot actions).
local function bind_exit(mode, key, action, args)
	rex.bind(mode .. "/" .. key, "mode_exit_after", { action = action, args = args })
end

local dirs = {
	h = "left",
	j = "down",
	k = "up",
	l = "right",
	left = "left",
	down = "down",
	up = "up",
	right = "right",
}

-- Mode-switch keys inside every mode (locked only exits with ctrl+g).
-- Declared first so mode-specific bindings below can override a clash.
for _, mode in ipairs(mode_names) do
	if mode ~= "locked" then
		for other, key in pairs(mode_key) do
			if other == mode then
				rex.bind(mode .. "/" .. key, "client.mode.exit_all")
			else
				rex.bind(mode .. "/" .. key, "mode_switch", { name = other })
			end
		end
		rex.bind(mode .. "/enter", "client.mode.exit_all")
	end
end

-- Normal level: mode entries and the zellij alt shortcuts.
for name, key in pairs(mode_key) do
	rex.bind(key, "client.mode.enter", { name = name })
end
for key, d in pairs(dirs) do
	rex.bind("alt+" .. key, "pane.focus", { direction = d })
end
rex.bind("alt+n", "pane.split.auto")
rex.bind("alt+f", "pane.minimize_all_floating")
rex.bind("alt+i", "client.tab.move.backward")
rex.bind("alt+o", "client.tab.move.forward")

-- Locked: only ctrl+g exits; escape goes to the app (nvim) instead of leaving.
rex.bind("locked/ctrl+g", "client.mode.exit_all")
rex.bind("locked/escape", "pane.send_key", { key = "escape" })

-- Pane mode
for key, d in pairs(dirs) do
	bind_stay("pane", key, "pane.focus", { direction = d })
end
bind_exit("pane", "n", "pane.split.auto")
bind_exit("pane", "d", "pane.split.down")
bind_exit("pane", "r", "pane.split.right")
bind_exit("pane", "x", "pane.close")
bind_exit("pane", "f", "pane.zoom")
bind_exit("pane", "e", "pane.float")
bind_exit("pane", "c", "pane.rename")
bind_exit("pane", "p", "session.switch")
bind_exit("pane", "w", "pane.minimize_all_floating")

-- Tab mode
for _, key in ipairs({ "h", "k", "left", "up" }) do
	bind_stay("tab", key, "client.tab.previous")
end
for _, key in ipairs({ "j", "l", "right", "down" }) do
	bind_stay("tab", key, "client.tab.next")
end
for i = 1, 9 do
	bind_exit("tab", tostring(i), "client.tab.goto", { index = i })
end
bind_exit("tab", "n", "client.tab.new")
bind_exit("tab", "r", "client.tab.rename")
bind_exit("tab", "x", "client.tab.close")
bind_exit("tab", "b", "pane.move_to_tab")

-- Resize and move modes
for key, d in pairs(dirs) do
	bind_stay("resize", key, "pane.resize", { direction = d })
	bind_stay("move", key, "pane.move", { direction = d })
end

-- Scroll mode (zellij scroll and search merged)
for _, key in ipairs({ "h", "left", "ctrl+b", "pageup" }) do
	bind_stay("scroll", key, "client.scroll.page_up")
end
for _, key in ipairs({ "l", "right", "ctrl+f", "pagedown" }) do
	bind_stay("scroll", key, "client.scroll.page_down")
end
bind_stay("scroll", "[", "client.prompt.previous")
bind_stay("scroll", "]", "client.prompt.next")
bind_stay("scroll", "n", "client.find.next")
bind_stay("scroll", "p", "client.find.previous")
bind_exit("scroll", "s", "client.find.open")
bind_exit("scroll", "ctrl+c", "client.scroll.bottom")

-- Session mode
bind_exit("session", "w", "session.switch")
bind_exit("session", "c", "client.settings")
bind_exit("session", "a", "client.about")
bind_exit("session", "f", "client.window.fullscreen.toggle")
