-- Zellij-style modal keybindings for Rex.
-- Rex defaults stay untouched. Rex rule: newest binding wins and the config
-- file outranks client defaults, so rex.unbind is only used for ctrl+n (see TODO.md). We replace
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
-- "locked" is the exception: non-exclusive so unbound keys fall through to the
-- terminal. The passthrough binds at the end of the file cover every Rex key.
for _, name in ipairs(mode_names) do
	rex.mode(name, { exclusive = name ~= "locked" })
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
local ratio_min = 0.1

-- Layout leaves name their block either as `block_id` or as `block` (string or table).
local function node_block_id(node)
	local b = node.block_id or node.block
	if type(b) == "table" then
		b = b.block_id or b.id
	end
	return b
end

-- Rects arrive as {x, y, w, h} (like layer bounds) or as a keyed table.
local function node_rect(node)
	local r = node.rect
	assert(type(r) == "table", "layout node has no rect")
	return r[1] or r.x, r[2] or r.y, r[3] or r.w or r.width, r[4] or r.h or r.height
end

local function node_block_first(node)
	while node.split do
		node = node.split.before
	end
	return node_block_id(node)
end

-- Finds, per side, the nearest ancestor split whose border is that edge of the block.
-- Without it a resize cannot know which border to move; a side with no split touches
-- the window border and stays absent (zellij does nothing there either).
local function layout_edges(layout, block_id)
	assert(layout and block_id, "layout and block_id are required")
	local edges, found = {}, 0
	local function walk(node, ancestors)
		if node.split then
			local sp = node.split
			ancestors[#ancestors + 1] = { node = node, side_in = "before" }
			walk(sp.before, ancestors)
			ancestors[#ancestors].side_in = "after"
			walk(sp.after, ancestors)
			ancestors[#ancestors] = nil
		elseif node_block_id(node) == block_id then
			found = found + 1
			-- Innermost ancestor first: later (deeper) entries must win, so iterate outward.
			for i = #ancestors, 1, -1 do
				local a = ancestors[i]
				local sp = a.node.split
				local side
				if sp.direction == "horizontal" then
					side = (a.side_in == "after") and "left" or "right"
				else
					side = (a.side_in == "after") and "up" or "down"
				end
				if not edges[side] then
					edges[side] = { node = a.node, side_in = a.side_in }
				end
			end
		end
	end
	walk(layout, {})
	assert(found == 1, "focused block must appear exactly once in the tiled layout")
	return edges
end

-- Moves one edge of the focused tiled block by delta (window fraction, + grows).
-- Splits store a ratio of their own rect, so the step is rescaled before applying.
local function pane_edge_move(layer, block_id, side, delta)
	assert(direction_valid[side], "invalid side")
	local edge = layout_edges(layer.layout, block_id)[side]
	if not edge then
		return
	end
	local sp = edge.node.split
	local _, _, rw, rh = node_rect(edge.node)
	local extent = (sp.direction == "horizontal") and rw or rh
	assert(extent and extent > 0, "split rect has no extent")
	-- Growing a block in `before` raises the ratio; in `after` it lowers it.
	local ratio_delta = (edge.side_in == "before") and delta / extent or -delta / extent
	local ratio = math.max(ratio_min, math.min(1 - ratio_min, sp.ratio + ratio_delta))
	local other = (edge.side_in == "before") and sp.after or sp.before
	local before_id = (edge.side_in == "before") and block_id or node_block_first(other)
	local after_id = (edge.side_in == "before") and node_block_first(other) or block_id
	local _, err = rex.session.resize_pane({
		direction = sp.direction,
		before_block_id = before_id,
		after_block_id = after_id,
		ratio = ratio,
	})
	assert(not err, err)
end

-- Shared float rule: stay inside the window and never collapse.
local function layer_bounds_set(layer, x, y, w, h)
	x, y = math.max(0, x), math.max(0, y)
	w = math.max(resize_size_min, math.min(w, 1 - x))
	h = math.max(resize_size_min, math.min(h, 1 - y))
	assert(w <= 1 and h <= 1)
	local _, err = rex.session.resize_layer({ layer_id = layer.layer_id, bounds = { x, y, w, h } })
	assert(not err, err)
end

-- Rex embeds Lua 5.1 (no `table.unpack`), so index the bounds directly.
local function layer_bounds_get(layer)
	local bounds = layer.bounds
	assert(type(bounds) == "table" and #bounds == 4, "floating layer bounds must be {x, y, w, h}")
	return bounds[1], bounds[2], bounds[3], bounds[4]
end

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
		local window, layer = view_focus(view)
		local delta = (mode == "grow") and resize_step or -resize_step
		if layer.kind ~= "floating" then
			if mode == "grow" then
				rex.client.queue("pane.resize", { direction = args.direction })
			elseif not window.tiled_zoomed_block_id then
				-- pane.resize cannot shrink, so move the edge through the layout tree.
				pane_edge_move(layer, window.focused_block_id, args.direction, delta)
			end
			return
		end
		local x, y, w, h = layer_bounds_get(layer)
		if args.direction == "left" then
			x, w = x - delta, w + delta
		elseif args.direction == "right" then
			w = w + delta
		elseif args.direction == "up" then
			y, h = y - delta, h + delta
		else
			h = h + delta
		end
		layer_bounds_set(layer, x, y, w, h)
	end,
})

-- Zellij Resize Increase/Decrease: the focused pane grows (or shrinks) on every side
-- that has a neighbour; floats do the same on all four edges.
rex.action({
	name = "pane_resize_all",
	title = "Resize Pane On All Sides",
	args = { mode = "string" },
	run = function(ctx, args)
		assert(args.mode == "grow" or args.mode == "shrink", "invalid mode")
		local view, err = rex.session.view({})
		assert(view, err)
		local window, layer = view_focus(view)
		-- Zoomed panes hide their real size, so resizing would be invisible.
		if window.tiled_zoomed_block_id then
			return
		end
		local delta = (args.mode == "grow") and resize_step or -resize_step
		if layer.kind == "floating" then
			local x, y, w, h = layer_bounds_get(layer)
			layer_bounds_set(layer, x - delta, y - delta, w + 2 * delta, h + 2 * delta)
			return
		end
		for _, side in ipairs({ "left", "right", "up", "down" }) do
			-- Each move changes ratios, so re-read the view to keep rects current.
			local view_now, err_now = rex.session.view({})
			assert(view_now, err_now)
			local window_now, layer_now = view_focus(view_now)
			pane_edge_move(layer_now, window_now.focused_block_id, side, delta)
		end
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

-- Normal-level bind that also records the key, so locked mode can hand it back to
-- the pane without keeping a second list in sync by hand.
-- key_send is what locked mode sends to the pane when the bound key is a physical-key
-- code (e.g. alt+[BracketRight]) that send_key may not accept; it defaults to the key.
local keys_global = {}
local keys_send = {}
local function bind_global(key, action, args, key_send)
	rex.bind(key, action, args)
	keys_global[#keys_global + 1] = key
	keys_send[key] = key_send
end

-- Normal level: mode entries and the zellij alt shortcuts.
for name, key in pairs(mode_key) do
	bind_global(key, "client.mode.enter", { name = name })
end
for key, d in pairs(dirs) do
	if d == "up" or d == "down" then
		bind_global("alt+" .. key, "pane_focus_or_tab", { direction = d })
	else
		bind_global("alt+" .. key, "pane.focus", { direction = d })
	end
end
bind_global("alt+n", "pane.split.auto")
bind_global("alt+f", "floating_toggle")
bind_global("alt+i", "client.tab.move.backward")
bind_global("alt+o", "client.tab.move.forward")

-- Zellij Alt +/-. The Spanish layout has + and - unshifted, so + is the physical
-- [BracketRight] key (rex matches on the unshifted key); = is the US/zellij default.
bind_global("alt+[BracketRight]", "pane_resize_all", { mode = "grow" }, "alt++")
bind_global("alt+=", "pane_resize_all", { mode = "grow" })
bind_global("alt+[NumpadAdd]", "pane_resize_all", { mode = "grow" }, "alt++")
bind_global("alt+-", "pane_resize_all", { mode = "shrink" })
bind_global("alt+[NumpadSubtract]", "pane_resize_all", { mode = "shrink" }, "alt+-")

-- ctrl+n is the Windows default for window_new and is too easy to hit by accident.
-- Unbinding (instead of rebinding) lets the key reach the terminal (shell history, nvim completion).
rex.unbind("ctrl+n")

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

for _, key in ipairs({ "[BracketRight]", "=", "[NumpadAdd]" }) do
	bind_stay("resize", key, "pane_resize_all", { mode = "grow" })
end
for _, key in ipairs({ "-", "[NumpadSubtract]" }) do
	bind_stay("resize", key, "pane_resize_all", { mode = "shrink" })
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
bind_exit("session", "s", "client.sidebar.toggle")

-- Windows client defaults (super = ctrl), minus the copy/ mode keys and ctrl+g.
-- rex.bindings() cannot see client defaults, so they are listed by hand: refresh
-- from [keybinds] in %LOCALAPPDATA%\Superlogical\Rex\default_config.ini after Rex updates.
local keys_default_win32 = {
	"ctrl+shift+p",
	"ctrl+shift+o",
	"ctrl+,",
	"f1",
	"f6",
	"ctrl+shift+,",
	"ctrl+k",
	"ctrl+p",
	"ctrl+shift+f",
	"ctrl+shift+t",
	"ctrl+tab",
	"ctrl+shift+]",
	"ctrl+shift+tab",
	"ctrl+shift+[",
	"ctrl+shift+pageup",
	"ctrl+shift+pagedown",
	"ctrl+shift+1",
	"ctrl+shift+2",
	"ctrl+shift+3",
	"ctrl+shift+4",
	"ctrl+shift+5",
	"ctrl+shift+6",
	"ctrl+shift+7",
	"ctrl+shift+8",
	"ctrl+shift+9",
	"ctrl+d",
	"ctrl+shift+d",
	"ctrl+alt+enter",
	"ctrl+alt+m",
	"ctrl+alt+shift+enter",
	"ctrl+]",
	"ctrl+[",
	"ctrl+alt+shift+[",
	"ctrl+alt+shift+]",
	"ctrl+alt+shift+up",
	"ctrl+alt+shift+left",
	"ctrl+alt+shift+down",
	"ctrl+alt+shift+right",
	"ctrl+shift+enter",
	"ctrl+shift+w",
	"ctrl+shift+c",
	"ctrl+c",
	"ctrl+shift+v",
	"ctrl+v",
	"shift+insert",
	"ctrl+shift+k",
	"ctrl+shift+a",
	"shift+pageup",
	"ctrl+pageup",
	"shift+pagedown",
	"ctrl+pagedown",
	"ctrl+home",
	"ctrl+end",
	"ctrl+f",
	"f3",
	"shift+f3",
	"ctrl+shift+i",
	"ctrl+shift+g",
	"ctrl+insert",
	"ctrl+shift+insert",
	"ctrl+shift+m",
	"ctrl+n",
	"f11",
	"alt+enter",
	"ctrl+/",
	"ctrl+.",
	"ctrl+shift+s",
	"ctrl+-",
	"ctrl+0",
	"ctrl+shift+n",
	"ctrl+alt+t",
}

-- Locked = zellij passthrough: every key Rex would handle is re-sent to the pane as-is.
-- Mode bindings are checked before global and default ones, so this overrides them.
-- ctrl+g is skipped so locked can always be left.
local keys_locked_passthrough = {}
local key_seen = {}
for _, list in ipairs({ keys_global, keys_default_win32 }) do
	for _, key in ipairs(list) do
		if key ~= mode_key.locked and not key_seen[key] then
			key_seen[key] = true
			keys_locked_passthrough[#keys_locked_passthrough + 1] = key
		end
	end
end
assert(#keys_locked_passthrough > 0, "locked passthrough list is empty")
assert(not key_seen[mode_key.locked], "ctrl+g must stay out of the passthrough")
for _, key in ipairs(keys_locked_passthrough) do
	rex.bind("locked/" .. key, "pane.send_key", { key = keys_send[key] or key })
end
