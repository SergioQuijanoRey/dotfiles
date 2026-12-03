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

-- Run an action then return to normal, like zellij's `X; SwitchToMode "normal"`.
-- Custom actions (no dot, Rex naming rule) go through rex.invoke because
-- rex.client.queue only knows the client's built-in dotted actions.
rex.action({
	name = "mode_exit_after",
	title = "Run Then Exit Mode",
	args = { action = "string", args = "object?" },
	run = function(ctx, args)
		assert(args.action ~= "", "action name is empty")
		if args.action:find(".", 1, true) then
			rex.client.queue(args.action, args.args)
		else
			local _, err = rex.invoke(args.action, args.args or {})
			assert(not err, err)
		end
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

-- Smart actions. They need the session layout, so they read it synchronously
-- (rex.session.*) and queue client actions after, because a plain bind cannot branch.

local direction_valid = { left = true, down = true, up = true, right = true }

-- Resolves where focus is: zellij treats floating and tiled panes differently, so
-- every smart action first needs the active window and the layer of the focused block.
local function view_focus(view)
	assert(view and view.active_window_id, "session view has no active window")
	local window
	for _, w in ipairs(view.windows or {}) do
		if w.window_id == view.active_window_id or w.id == view.active_window_id then
			window = w
		end
	end
	assert(window, "active window not found in session view")
	assert(window.focused_block_id, "active window has no focused block")
	local layer_focused, count = nil, 0
	for _, layer in ipairs(window.layers or {}) do
		for _, block in ipairs(layer.blocks or {}) do
			local block_id = type(block) == "table" and (block.block_id or block.id) or block
			if block_id == window.focused_block_id then
				layer_focused, count = layer, count + 1
			end
		end
	end
	assert(count == 1, "focused block must be in exactly one layer")
	return window, layer_focused
end

local resize_step = 0.05
local resize_size_min = 0.1

-- Zellij resizes floats and tiles with the same keys. pane.resize only moves tiled
-- borders, so floats go through session.resize_layer (bounds are window fractions).
-- mode "shrink" pulls the edge on the given side inward (zellij's H/J/K/L).
rex.action({
	name = "pane_resize_smart",
	title = "Resize Pane (tiled or floating)",
	args = { direction = "string", mode = "string?" },
	run = function(ctx, args)
		assert(direction_valid[args.direction], "invalid direction")
		local mode = args.mode or "grow"
		assert(mode == "grow" or mode == "shrink", "invalid mode")
		local view, err = rex.session.view({})
		assert(view, err)
		local _, layer = view_focus(view)
		if layer.kind ~= "floating" then
			rex.client.queue("pane.resize", { direction = args.direction })
			return
		end
		-- Rex embeds Lua 5.1 (no `table.unpack`), so index the bounds directly.
		local bounds = layer.bounds
		assert(type(bounds) == "table" and #bounds == 4, "floating layer bounds must be {x, y, w, h}")
		local x, y, w, h = bounds[1], bounds[2], bounds[3], bounds[4]
		local delta = (mode == "grow") and resize_step or -resize_step
		if args.direction == "left" then
			x, w = x - delta, w + delta
		elseif args.direction == "right" then
			w = w + delta
		elseif args.direction == "up" then
			y, h = y - delta, h + delta
		else
			h = h + delta
		end
		-- Clamp so the float stays inside the window and never collapses.
		x, y = math.max(0, x), math.max(0, y)
		w = math.max(resize_size_min, math.min(w, 1 - x))
		h = math.max(resize_size_min, math.min(h, 1 - y))
		local layer_bounds_new = { x, y, w, h }
		assert(w <= 1 and h <= 1)
		local _, err_resize = rex.session.resize_layer({ layer_id = layer.layer_id, bounds = layer_bounds_new })
		assert(not err_resize, err_resize)
	end,
})

-- Zellij MoveFocusOrTab: alt+up/down move between panes and fall through to the
-- previous/next tab at the edge. Focus change is detected by comparing focused blocks.
rex.action({
	name = "pane_focus_or_tab",
	title = "Focus Pane or Switch Tab",
	args = { direction = "string" },
	run = function(ctx, args)
		assert(args.direction == "up" or args.direction == "down", "direction must be up or down")
		local view_before, err = rex.session.view({})
		assert(view_before, err)
		local window_before = view_focus(view_before)
		local _, err_focus = rex.session.focus_direction({ direction = args.direction, wrap = false })
		assert(not err_focus, err_focus)
		local view_after, err_after = rex.session.view({})
		assert(view_after, err_after)
		local window_after = view_focus(view_after)
		if window_after.focused_block_id == window_before.focused_block_id then
			rex.client.queue(args.direction == "up" and "client.tab.previous" or "client.tab.next")
		end
	end,
})

-- Zellij ToggleFloatingPanes: with no float, create one; otherwise show/hide them all.
rex.action({
	name = "floating_toggle",
	title = "Toggle Floating Panes",
	run = function(ctx, args)
		local view, err = rex.session.view({})
		assert(view, err)
		local window = view_focus(view)
		local has_floating = false
		for _, layer in ipairs(window.layers or {}) do
			if layer.kind == "floating" then
				has_floating = true
			end
		end
		rex.client.queue(has_floating and "pane.minimize_all_floating" or "pane.new_floating")
	end,
})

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
	if d == "up" or d == "down" then
		rex.bind("alt+" .. key, "pane_focus_or_tab", { direction = d })
	else
		rex.bind("alt+" .. key, "pane.focus", { direction = d })
	end
end
rex.bind("alt+n", "pane.split.auto")
rex.bind("alt+f", "floating_toggle")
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
bind_exit("pane", "p", "client.tab.switch")
bind_exit("pane", "w", "floating_toggle")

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
	bind_stay("resize", key, "pane_resize_smart", { direction = d })
	bind_stay("move", key, "pane.move", { direction = d })
end

for _, key in ipairs({ "h", "j", "k", "l" }) do
	bind_stay("resize", "shift+" .. key, "pane_resize_smart", { direction = dirs[key], mode = "shrink" })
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
bind_exit("session", "/", "client.sidebar.toggle")
