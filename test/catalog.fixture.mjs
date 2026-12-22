// A small invented shop, in the shape CATALOG_SQL answers.
import { buildCatalog } from "../mods/sqlserver/catalog.js";
const S = "\u001f";
const r = (...rows) => ({ rows: rows.map((x) => [x.join(S)]) });
const col = (o, i, name, type = "int", len = 4, nullable = 0, identity = 0, computed = 0) => [o, i, name, type, len, 9, 2, nullable, identity, computed];
export const catalog = buildCatalog([
  r([1, "dbo", "Customer", "U", 0], [2, "dbo", "Sales_Order", "U", 0], [3, "sales", "Order_Item", "U", 0], [4, "sales", "SP_Close_Order", "P", 1], [5, "dbo", "FN_Total", "FN", 0], [6, "dbo", "Order Notes", "V", 0], [7, "sales", "FN_Items", "IF", 0]),
  r(col(1, 1, "Customer_Id", "int", 4, 0, 1), col(1, 2, "Name", "nvarchar", 100), col(1, 3, "Email", "varchar", -1, 1),
    col(2, 1, "Order_Id", "int", 4, 0, 1), col(2, 2, "Customer_Id"), col(2, 3, "Created_At", "datetime", 8), col(2, 4, "Total", "decimal", 9, 1, 0, 1),
    col(3, 1, "Order_Id"), col(3, 2, "Line"), col(3, 3, "Price", "decimal", 9),
    col(6, 1, "Order_Id"), col(6, 2, "User"), col(7, 1, "Line")),
  r([1, 1], [2, 1], [3, 1], [3, 2]),
  r([90, "FK_Order_Customer", 2, 2, 1, 1], [91, "FK_Item_Order", 3, 1, 2, 1]),
  r([4, 1, "@Order_Id", "int", 4, 10, 0, 0], [4, 2, "@Note", "varchar", 20, 0, 0, 0], [4, 3, "@Done", "bit", 1, 1, 0, 1], [5, 0, "", "decimal", 9, 9, 2, 1], [5, 1, "@Order_Id", "int", 4, 10, 0, 0]),
]);
