-- INSERT INTO `cache` VALUES ('ghost','in a comment',0);
CREATE TABLE `cache` (
  `key` varchar(255) NOT NULL, -- don't drop this column
  /***/ /* a */ /* bc */ /* def */ -- it's split somewhere
  `value` mediumtext NOT NULL COMMENT 'must be unique, or null',
  `index` int DEFAULT NULL, # isn't a key either
  `period` int /* it's quoted; really */ DEFAULT NULL,
  PRIMARY KEY (`key`),
  KEY `cache_index` (`index`),
  KEY `cache_prefix` (`value`(20)),
  INDEX (`period`)
) ENGINE=InnoDB;
INSERT INTO `cache` VALUES
('alpha','one',7,1), -- ('ghost','between rows',0,0),
/* ('ghost','block',0,0), */
('beta','it''s \'two\'',8,-2);
/* INSERT INTO `cache` VALUES ('ghost','block',0,0); */

CREATE TABLE unquoted (key varchar(20) NOT NULL, index int, body text, KEY body_key (body(10)));
INSERT INTO unquoted VALUES ('k',1,'CREATE TABLE ghost (id int); INSERT INTO unquoted VALUES (1);'),('#2',2,'a -- b /* c');

CREATE TABLE `shop`.`big` (`id` bigint NOT NULL, `code` int);
INSERT INTO `shop`.`big` VALUES (9007199254740993,007),(9007199254740992,7),(-9223372036854775808,0);
