-- Migration 0115: add 24 warm-up exercises that coaches' own warm-up sheets use but the
-- system catalog lacks. Insert only: no existing exercise, plan or set log changes.
-- Idempotent. If a coach already made a same-name exercise, adopt it in the admin console right
-- after applying (spec 053): that path also refreshes the main-lift flags of the plan rows using it.
-- Rollback: keep the rows; coaches may already reference them.
BEGIN;
SET search_path TO public;

INSERT INTO exercises (
  id, name, name_en, exercise_type, main_lift_family,
  is_competition_lift, muscle_groups, equipment, movement_pattern
) VALUES
  ('00000000-0000-0000-ca72-000000000001'::UUID, '弹力带肩外旋', 'Banded Shoulder External Rotation', 'accessory', NULL, FALSE, ARRAY['shoulder']::TEXT[], ARRAY['band']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000002'::UUID, '招财猫', 'Banded 90/90 Shoulder External Rotation', 'accessory', NULL, FALSE, ARRAY['shoulder']::TEXT[], ARRAY['band']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000003'::UUID, 'YTWL', 'YTWL Raise', 'accessory', NULL, FALSE, ARRAY['shoulder', 'back']::TEXT[], ARRAY['dumbbell', 'band']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000004'::UUID, '前锯肌推墙', 'Serratus Wall Slide', 'accessory', NULL, FALSE, ARRAY['shoulder']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000005'::UUID, '肩胛后缩下沉', 'Scapular Retraction and Depression', 'accessory', NULL, FALSE, ARRAY['back', 'trap']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000006'::UUID, '空杆肩胛伸缩', 'Empty Bar Scapular Protraction and Retraction', 'accessory', NULL, FALSE, ARRAY['shoulder', 'back']::TEXT[], ARRAY['barbell']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000007'::UUID, '弹力带推胸', 'Banded Chest Press', 'accessory', NULL, FALSE, ARRAY['chest']::TEXT[], ARRAY['band']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000008'::UUID, '胸肌靠墙拉伸', 'Wall Pec Stretch', 'accessory', NULL, FALSE, ARRAY['chest']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000009'::UUID, '泡沫轴胸椎伸展', 'Foam Roller Thoracic Extension', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['other']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000a'::UUID, '侧卧胸椎旋转', 'Side-Lying Thoracic Rotation', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000b'::UUID, '眼镜蛇式', 'Cobra Stretch', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000c'::UUID, '桥式(起桥)', 'Bridge Hold (Bench Arch Prep)', 'accessory', NULL, FALSE, ARRAY['back']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000d'::UUID, '泡沫轴松解', 'Foam Rolling', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['other']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000e'::UUID, '哑铃压脚踝', 'Dumbbell-Loaded Ankle Stretch', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['dumbbell']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-00000000000f'::UUID, '踝墙滑动', 'Knee-to-Wall Ankle Mobilization', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000010'::UUID, '弹力带踝松动', 'Banded Ankle Mobilization', 'accessory', NULL, FALSE, ARRAY['mobility']::TEXT[], ARRAY['band']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000011'::UUID, '反向上踢腿', 'Reverse Leg Kick-Up', 'accessory', NULL, FALSE, ARRAY['core']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000012'::UUID, '侧支撑蚌式抬腿', 'Side Plank Clamshell', 'accessory', NULL, FALSE, ARRAY['glute', 'core']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000013'::UUID, '动态青蛙趴', 'Dynamic Frog Stretch', 'accessory', NULL, FALSE, ARRAY['adductor', 'hip']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000014'::UUID, '动态左右开胯', 'Dynamic Side-to-Side Hip Opener', 'accessory', NULL, FALSE, ARRAY['adductor', 'hip']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000015'::UUID, '体前屈触踝', 'Forward Fold Ankle Reach', 'accessory', NULL, FALSE, ARRAY['hamstring']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000016'::UUID, '仰卧腹式呼吸', 'Supine 360 Breathing', 'accessory', NULL, FALSE, ARRAY['core']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000017'::UUID, '卧推预备姿势呼吸', 'Bench Setup Breathing', 'accessory', NULL, FALSE, ARRAY['core']::TEXT[], ARRAY['bodyweight']::TEXT[], ARRAY['warm_up']::TEXT[]),
  ('00000000-0000-0000-ca72-000000000018'::UUID, '杠铃站立支撑呼吸', 'Standing Barbell Bracing Breath', 'accessory', NULL, FALSE, ARRAY['core']::TEXT[], ARRAY['barbell']::TEXT[], ARRAY['warm_up']::TEXT[])
ON CONFLICT (id) DO NOTHING;

COMMIT;
