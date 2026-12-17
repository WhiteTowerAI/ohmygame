extends Node2D

const SPEED := 260.0

@onready var player: Polygon2D = $Player


func _ready() -> void:
	print("Game started")


func _process(delta: float) -> void:
	var direction := Input.get_vector("ui_left", "ui_right", "ui_up", "ui_down")
	player.position += direction * SPEED * delta
	player.position = player.position.clamp(Vector2(18, 18), get_viewport_rect().size - Vector2(18, 18))
